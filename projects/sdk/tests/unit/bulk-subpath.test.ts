import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { err, errAsync, ok, okAsync, type Result } from "neverthrow"
import { describe, expect, test } from "vitest"
import type { Client as DefaultClient } from "../../src/index.js"
import type { Client as EffectClient } from "../../src/effect.js"
import { apiErrorDetail } from "../../src/api-errors.js"
import {
    fetchChannelsBatch,
    fetchChannelsBatchEffect,
    fetchMembersBatch,
    restoreChannelPermissions,
    safeDenyChannelPermissions,
    type ChannelsBatchClient,
    type ChannelsBatchEffectClient,
    type ChannelPermissionSnapshot,
    type MembersBatchClient,
    type SafeOverwriteClient,
} from "../../src/bulk.js"
import { ChannelOperationError, ChannelType, type GuildChannel, type PermissionOverwrite } from "../../src/channels.js"
import { CancelledError, ClientClosedError, ConfigurationError } from "../../src/errors.js"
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
    test("fetchMembersBatch serializes concurrent gateway streams per client and chunks in batches of 100", async () => {
        let activeStreams = 0
        let maxConcurrentStreams = 0
        const observedBatchSizes: number[] = []

        const client: MembersBatchClient<MemberChunkError> = {
            members: {
                iterateChunks(_guildId, query) {
                    const requested = query.userIds ?? []
                    observedBatchSizes.push(requested.length)
                    return {
                        async *[Symbol.asyncIterator](): AsyncIterator<Result<MemberChunk, MemberChunkError>> {
                            activeStreams++
                            maxConcurrentStreams = Math.max(maxConcurrentStreams, activeStreams)
                            try {
                                await Promise.resolve()
                                await Promise.resolve()
                                yield ok({
                                    guildId,
                                    index: 0,
                                    count: 1,
                                    members: requested.map((id) => makeMember(id)),
                                })
                            } finally {
                                activeStreams--
                            }
                        },
                    }
                },
            },
        }

        const idsFirst = Array.from({ length: 120 }, (_, index) => String(1000 + index))
        const idsSecond = Array.from({ length: 15 }, (_, index) => String(2000 + index))

        const [first, second] = await Promise.all([
            fetchMembersBatch(client, guildId, [...idsFirst, idsFirst[0]!], { budgetMs: 10_000 }),
            fetchMembersBatch(client, guildId, idsSecond, { budgetMs: 10_000 }),
        ])

        expect(maxConcurrentStreams).toBe(1)
        expect(observedBatchSizes).toEqual([100, 20, 15])
        expect(first.isOk() && first.value.members.size).toBe(120)
        expect(first.isOk() && first.value.timedOut).toBe(false)
        expect(second.isOk() && second.value.members.size).toBe(15)
    })

    test("fetchMembersBatch sleeps retryAfterMs on rateLimit within budget and never marks unread IDs absent", async () => {
        let now = 1_000
        const sleeps: number[] = []
        let attempt = 0

        const client: MembersBatchClient<MemberChunkError | GuildOperationError> = {
            members: {
                iterateChunks(_guildId, query) {
                    const requested = query.userIds ?? []
                    return {
                        async *[Symbol.asyncIterator](): AsyncIterator<
                            Result<MemberChunk, MemberChunkError | GuildOperationError>
                        > {
                            attempt++
                            // First attempt hits rateLimit that fits inside budgetMs
                            if (attempt === 1) {
                                yield err(new MemberChunkError({ reason: "rateLimit", retryAfterMs: 300 }))
                                return
                            }
                            // Second attempt succeeds for batch 1 (omitting "102" and "103")
                            if (attempt === 2) {
                                yield ok({
                                    guildId,
                                    index: 0,
                                    count: 1,
                                    members: requested
                                        .filter((id) => id !== "102" && id !== "103")
                                        .map((id) => makeMember(id)),
                                    omittedUserIds: ["102", "103"],
                                })
                                return
                            }
                            // Third attempt (batch 2) hits a rateLimit whose wait exceeds remaining budget!
                            yield err(new MemberChunkError({ reason: "rateLimit", retryAfterMs: 5_000 }))
                        },
                    }
                },
                fetch(member) {
                    if (member.userId === "102") return okAsync(makeMember("102"))
                    return errAsync(
                        new GuildOperationError({
                            operation: "members.fetch",
                            reason: "notFound",
                            outcome: "rejected",
                            status: 404,
                            apiError: apiErrorDetail({ code: "UNKNOWN_MEMBER" }),
                        }),
                    )
                },
            },
        }

        const ids = Array.from({ length: 105 }, (_, index) => String(100 + index))
        const result = await fetchMembersBatch(client, guildId, ids, {
            budgetMs: 1_000,
            fallbackToRest: true,
            now: () => now,
            sleep: async (ms) => {
                sleeps.push(ms)
                now += ms
            },
        })

        expect(result.isOk()).toBe(true)
        if (result.isOk()) {
            expect(sleeps).toEqual([300])
            expect(result.value.timedOut).toBe(true)
            // Batch 1 resolved 98 via gateway + "102" via REST fallback = 99
            expect(result.value.members.size).toBe(99)
            expect(result.value.members.has("102")).toBe(true)
            // Only "103" was confirmed UNKNOWN_MEMBER via REST
            expect(result.value.missingIds).toEqual(["103"])
            // Unread batch 2 ("200".."204") MUST appear in unknownIds, never missingIds!
            expect(result.value.unknownIds).toEqual(["200", "201", "202", "203", "204"])
        }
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

    test("fetchMembersBatch keeps FIFO mutex intact when a queued waiter cancels or times out while an earlier caller still runs", async () => {
        let activeStreams = 0
        let maxConcurrentStreams = 0
        let releaseCallA!: () => void
        let startedA!: () => void
        const callAStarted = new Promise<void>((resolve) => {
            startedA = resolve
        })
        const callAGate = new Promise<void>((resolve) => {
            releaseCallA = resolve
        })
        const startedBatches: string[] = []

        const client: MembersBatchClient<MemberChunkError> = {
            members: {
                iterateChunks(_guildId, query) {
                    const requested = query.userIds ?? []
                    return {
                        async *[Symbol.asyncIterator](): AsyncIterator<Result<MemberChunk, MemberChunkError>> {
                            activeStreams++
                            maxConcurrentStreams = Math.max(maxConcurrentStreams, activeStreams)
                            startedBatches.push(requested[0] ?? "")
                            try {
                                if (requested[0] === "1001") {
                                    startedA()
                                    await callAGate
                                }
                                yield ok({
                                    guildId,
                                    index: 0,
                                    count: 1,
                                    members: requested.map((id) => makeMember(id)),
                                })
                            } finally {
                                activeStreams--
                            }
                        },
                    }
                },
            },
        }

        const callA = fetchMembersBatch(client, guildId, ["1001"], { budgetMs: 10_000 })
        await callAStarted

        const controllerB = new AbortController()
        const callB = fetchMembersBatch(client, guildId, ["1002"], {
            budgetMs: 10_000,
            signal: controllerB.signal,
        })
        controllerB.abort()
        const resB = await callB
        expect(resB.isErr() && resB.error instanceof CancelledError).toBe(true)

        // Call B2 queues behind A and times out while A is still running
        const callB2 = fetchMembersBatch(client, guildId, ["1003"], { budgetMs: 5 })
        const resB2 = await callB2
        expect(resB2.isOk() && resB2.value.timedOut).toBe(true)

        // Call C arrives while Call A is STILL running and must wait for Call A to finish
        const callC = fetchMembersBatch(client, guildId, ["1004"], { budgetMs: 10_000 })
        await new Promise((resolve) => setTimeout(resolve, 15))
        expect(startedBatches).toEqual(["1001"])
        expect(maxConcurrentStreams).toBe(1)

        releaseCallA()
        const [resA, resC] = await Promise.all([callA, callC])
        expect(maxConcurrentStreams).toBe(1)
        expect(startedBatches).toEqual(["1001", "1004"])
        expect(resA.isOk() && resA.value.members.has("1001")).toBe(true)
        expect(resC.isOk() && resC.value.members.has("1004")).toBe(true)
    })

    test("fetchMembersBatch enforces a 50ms rate-limit retry delay floor and caps consecutive retries per batch", async () => {
        let now = 1_000
        const sleeps: number[] = []
        let attempts = 0

        const client: MembersBatchClient<MemberChunkError> = {
            members: {
                iterateChunks() {
                    return {
                        async *[Symbol.asyncIterator](): AsyncIterator<Result<MemberChunk, MemberChunkError>> {
                            attempts++
                            yield err(new MemberChunkError({ reason: "rateLimit", retryAfterMs: 0 }))
                        },
                    }
                },
            },
        }

        const result = await fetchMembersBatch(client, guildId, ["501", "502"], {
            budgetMs: 60_000,
            now: () => now,
            sleep: async (ms) => {
                sleeps.push(ms)
                now += ms
            },
        })

        expect(result.isOk()).toBe(true)
        if (result.isOk()) {
            expect(result.value.timedOut).toBe(false)
            expect(result.value.unknownIds).toEqual(["501", "502"])
            expect(result.value.missingIds).toEqual([])
        }
        expect(sleeps.length).toBeGreaterThan(0)
        expect(sleeps.length).toBeLessThanOrEqual(8)
        expect(sleeps.every((ms) => ms >= 50)).toBe(true)
        expect(attempts).toBe(sleeps.length + 1)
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

    test("fetchMembersBatch only sets timedOut when the deadline is reached or exceeded on rateLimit", async () => {
        let now = 1_000
        const sleeps: number[] = []
        let retryAfterMs: number | null = null

        const client: MembersBatchClient<MemberChunkError> = {
            members: {
                iterateChunks() {
                    return {
                        async *[Symbol.asyncIterator](): AsyncIterator<Result<MemberChunk, MemberChunkError>> {
                            yield err(new MemberChunkError({ reason: "rateLimit", retryAfterMs }))
                        },
                    }
                },
            },
        }

        // 1. retryAfterMs: null with remaining budget stops cleanly with timedOut: false
        const nullWithBudget = await fetchMembersBatch(client, guildId, ["601"], {
            budgetMs: 5_000,
            now: () => now,
            sleep: async (ms) => {
                sleeps.push(ms)
                now += ms
            },
        })
        expect(nullWithBudget.isOk()).toBe(true)
        if (nullWithBudget.isOk()) {
            expect(nullWithBudget.value.timedOut).toBe(false)
            expect(nullWithBudget.value.unknownIds).toEqual(["601"])
            expect(nullWithBudget.value.missingIds).toEqual([])
        }
        expect(sleeps).toEqual([])

        // 2. retryAfterMs: null when clock reaches/exceeds deadline during the chunk sets timedOut: true
        let reads = 0
        const nullPastDeadline = await fetchMembersBatch(client, guildId, ["602"], {
            budgetMs: 100,
            now: () => {
                reads++
                return reads <= 3 ? 1_000 : 1_150
            },
        })
        expect(nullPastDeadline.isOk()).toBe(true)
        if (nullPastDeadline.isOk()) {
            expect(nullPastDeadline.value.timedOut).toBe(true)
            expect(nullPastDeadline.value.unknownIds).toEqual(["602"])
        }

        // 3. retryAfterMs exceeding remaining budget sets timedOut: true
        retryAfterMs = 500
        now = 1_000
        const waitPastDeadline = await fetchMembersBatch(client, guildId, ["603"], {
            budgetMs: 200,
            now: () => now,
        })
        expect(waitPastDeadline.isOk()).toBe(true)
        if (waitPastDeadline.isOk()) {
            expect(waitPastDeadline.value.timedOut).toBe(true)
            expect(waitPastDeadline.value.unknownIds).toEqual(["603"])
        }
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

    test("fetchMembersBatch, fetchChannelsBatch and safeDenyChannelPermissions return errAsync(ConfigurationError) on invalid upfront inputs", async () => {
        const membersClient: MembersBatchClient<MemberChunkError> = {
            members: {
                iterateChunks() {
                    return {
                        async *[Symbol.asyncIterator](): AsyncIterator<Result<MemberChunk, MemberChunkError>> {
                            yield ok({ guildId, index: 0, count: 1, members: [] })
                        },
                    }
                },
            },
        }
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

        const badMemberCalls = [
            () => fetchMembersBatch(membersClient, "bad-guild", ["1"]),
            () => fetchMembersBatch(membersClient, guildId, ["bad-user"]),
            () => fetchMembersBatch(membersClient, guildId, ["1"], null as never),
            () => fetchMembersBatch(membersClient, guildId, ["1"], { budgetMs: 0 }),
            () => fetchMembersBatch(membersClient, guildId, ["1"], { now: "bad" as never }),
        ]
        for (const invoke of badMemberCalls) {
            const res = await invoke()
            expect(res.isErr() && res.error instanceof ConfigurationError).toBe(true)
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

    test("fetchMembersBatch releases memberChunkQueues slot if now() or waitForQueueSlot throws", async () => {
        const client: MembersBatchClient<MemberChunkError> = {
            members: {
                iterateChunks(_guildId, query) {
                    const requested = query.userIds ?? []
                    return {
                        async *[Symbol.asyncIterator](): AsyncIterator<Result<MemberChunk, MemberChunkError>> {
                            yield ok({
                                guildId,
                                index: 0,
                                count: 1,
                                members: requested.map((id) => makeMember(id)),
                            })
                        },
                    }
                },
            },
        }

        // Throw on second now() call (inside waitForQueueSlot argument evaluation, after queueing gate)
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

        // Throw inside waitForQueueSlot via signal.addEventListener
        const faultySignal = {
            aborted: false,
            addEventListener() {
                throw new Error("signal listener fault")
            },
            removeEventListener() {},
        }
        await expect(
            fetchMembersBatch(client, guildId, ["702"], {
                budgetMs: 5_000,
                signal: faultySignal as unknown as AbortSignal,
            }),
        ).rejects.toThrow("signal listener fault")

        // Subsequent call on the SAME client must acquire immediately without deadlocking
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

    test("default and Effect SDK Client types satisfy bulk client interfaces without casts", () => {
        const checkDefault = (client: DefaultClient) => ({
            members: fetchMembersBatch(client, guildId, ["1"]),
            channels: fetchChannelsBatch(client, guildId, ["1"]),
            deny: safeDenyChannelPermissions(client, channelId, guildId, ["SendMessages"]),
        })
        const checkEffect = (client: EffectClient) => fetchChannelsBatchEffect(client, guildId, ["1"])
        expect(typeof checkDefault).toBe("function")
        expect(typeof checkEffect).toBe("function")
    })
})
