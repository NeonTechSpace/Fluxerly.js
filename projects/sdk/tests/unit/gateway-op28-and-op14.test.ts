import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { describe, expect, test } from "vitest"
import type { ConnectionState } from "../../src/client.js"
import { routeDispatch } from "../../src/internal/gateway/dispatch-table.js"
import { automaticIgnoredEvents, automaticNeeds } from "../../src/internal/gateway/event-dispatches.js"
import {
    requestForumUnreadsOperation,
    updateSubscriptionsOperation,
    validateGuildSubscriptions,
    type GatewayWorkflowHost,
} from "../../src/internal/gateway-workflow.js"
import { decodeMessage } from "../../src/internal/message.js"
import { Opcode, opcodeName } from "../../src/internal/protocol/gateway.js"
import { decodeForumUnreads, validateForumUnreadsRequest } from "../../src/internal/thread-events.js"

function makeGatewayHost(shards: Record<number, ConnectionState>, totalShards = Object.keys(shards).length) {
    const sent: Array<{ shardId: number; op: number; d: unknown }> = []
    const shardMap = new Map(
        Object.entries(shards).map(([id, state]) => [
            Number(id),
            {
                state,
                submit:
                    state === "Connected"
                        ? (op: number, d: unknown) =>
                              Effect.sync(() => {
                                  sent.push({ shardId: Number(id), op, d })
                              })
                        : undefined,
            },
        ]),
    )
    const host: GatewayWorkflowHost = {
        state: {
            closingOrClosed: () => false,
            plan: { totalShards },
            shards: shardMap,
        },
    }
    return { host, sent }
}

describe("Opcode 28 REQUEST_FORUM_UNREADS and FORUM_UNREADS", () => {
    test("registers Opcode.requestForumUnreads = 28 and keeps FORUM_UNREADS under ignoredEvents auto", () => {
        expect(Opcode.requestForumUnreads).toBe(28)
        expect(opcodeName(Opcode.requestForumUnreads)).toBe("REQUEST_FORUM_UNREADS")
        const ignored = automaticIgnoredEvents(new Set(), automaticNeeds([]))
        expect(ignored).not.toContain("FORUM_UNREADS")
    })

    test("decodes and routes FORUM_UNREADS dispatches and rejects malformed payloads", () => {
        const decoded = decodeForumUnreads({
            guild_id: "100",
            channel_id: "200",
            threads: [
                { thread_id: "301", count: 12 },
                { thread_id: "302", missing: true },
            ],
        })
        expect(decoded).toEqual({
            guildId: "100",
            channelId: "200",
            threads: [
                { threadId: "301", count: 12 },
                { threadId: "302", missing: true },
            ],
        })
        expect(Object.isFrozen(decoded)).toBe(true)
        expect(Object.isFrozen(decoded?.threads[0])).toBe(true)

        // Malformed shapes: both count and missing, neither, duplicate thread_id, negative count
        expect(
            decodeForumUnreads({
                guild_id: "100",
                channel_id: "200",
                threads: [{ thread_id: "301", count: 1, missing: true }],
            }),
        ).toBeUndefined()
        expect(
            decodeForumUnreads({ guild_id: "100", channel_id: "200", threads: [{ thread_id: "301" }] }),
        ).toBeUndefined()
        expect(
            decodeForumUnreads({
                guild_id: "100",
                channel_id: "200",
                threads: [
                    { thread_id: "301", count: 1 },
                    { thread_id: "301", count: 2 },
                ],
            }),
        ).toBeUndefined()
        expect(
            decodeForumUnreads({ guild_id: "100", channel_id: "200", threads: [{ thread_id: "301", count: -1 }] }),
        ).toBeUndefined()

        const emitted: Array<{ event: string; value: unknown }> = []
        const routed = routeDispatch(
            "FORUM_UNREADS",
            { guild_id: "100", channel_id: "200", threads: [{ thread_id: "301", count: 5 }] },
            { messageDecoder: (raw) => decodeMessage(raw), inviteBase: "https://fluxer.gg" },
            { emit: (event, value) => emitted.push({ event, value }), bytes: 100 },
        )
        expect(routed.kind).toBe("delivered")
        expect(emitted).toEqual([
            {
                event: "forumUnreads",
                value: { guildId: "100", channelId: "200", threads: [{ threadId: "301", count: 5 }] },
            },
        ])
    })

    test("validates opcode 28 bounds (1..40 unique threads) and submits on owning shard", async () => {
        const valid = validateForumUnreadsRequest({
            guildId: "100",
            channelId: "200",
            threads: [{ threadId: "301", ackMessageId: "401" }, { threadId: "302" }],
        })
        expect(valid).toEqual({
            guild_id: "100",
            channel_id: "200",
            threads: [{ thread_id: "301", ack_message_id: "401" }, { thread_id: "302" }],
        })

        // Bounds rejections: empty, >40, duplicates, invalid ackMessageId
        expect(validateForumUnreadsRequest({ guildId: "100", channelId: "200", threads: [] })).toHaveProperty(
            "detail.path",
            "threads",
        )
        expect(
            validateForumUnreadsRequest({
                guildId: "100",
                channelId: "200",
                threads: Array.from({ length: 41 }, (_, i) => ({ threadId: String(i + 1) })),
            }),
        ).toHaveProperty("detail.path", "threads")
        expect(
            validateForumUnreadsRequest({
                guildId: "100",
                channelId: "200",
                threads: [{ threadId: "301" }, { threadId: "301" }],
            }),
        ).toHaveProperty("detail.constraint", "unique")

        const { host, sent } = makeGatewayHost({ 0: "Connected" }, 1)
        await Effect.runPromise(
            requestForumUnreadsOperation(host, {
                guildId: "100",
                channelId: "200",
                threads: [{ threadId: "301", ackMessageId: "401" }],
            }),
        )
        expect(sent).toEqual([
            {
                shardId: 0,
                op: Opcode.requestForumUnreads,
                d: { guild_id: "100", channel_id: "200", threads: [{ thread_id: "301", ack_message_id: "401" }] },
            },
        ])
    })
})

describe("Opcode 14 LAZY_REQUEST full 12 fields", () => {
    test("validates all 12 Fluxer fields, maps camelCase to wire names, and enforces all upstream bounds", () => {
        const wire = validateGuildSubscriptions({
            "100": {
                active: true,
                sync: true,
                syncNonce: 42,
                typing: false,
                memberListChannels: {
                    "200": [
                        [0, 99],
                        [100, 199],
                    ],
                },
                memberListOps: 1,
                members: ["300", "301"],
                focusedChannelId: "200",
                threads: true,
                threadMemberLists: ["400", "401"],
                stageAudience: {
                    "500": [
                        [0, 99],
                        [100, 199],
                        [200, 299],
                    ],
                },
                stageWatch: ["500", "501"],
            },
            "101": {
                focusedChannelId: null,
                memberListChannels: { "201": [] },
                stageAudience: { "502": [] },
                stageWatch: [],
            },
        })
        expect(wire).toEqual({
            subscriptions: {
                "100": {
                    active: true,
                    sync: true,
                    sync_nonce: 42,
                    typing: false,
                    member_list_channels: {
                        "200": [
                            [0, 99],
                            [100, 199],
                        ],
                    },
                    member_list_ops: 1,
                    members: ["300", "301"],
                    focused_channel_id: "200",
                    threads: true,
                    thread_member_lists: ["400", "401"],
                    stage_audience: {
                        "500": [
                            [0, 99],
                            [100, 199],
                            [200, 299],
                        ],
                    },
                    stage_watch: ["500", "501"],
                },
                "101": {
                    focused_channel_id: null,
                    member_list_channels: { "201": [] },
                    stage_audience: { "502": [] },
                    stage_watch: [],
                },
            },
        })

        // Range span > 99
        expect(validateGuildSubscriptions({ "100": { memberListChannels: { "200": [[0, 100]] } } })).toHaveProperty(
            "detail.constraint",
            "range",
        )
        // Range end > 100_000
        expect(
            validateGuildSubscriptions({ "100": { memberListChannels: { "200": [[99_950, 100_001]] } } }),
        ).toHaveProperty("detail.constraint", "range")
        // >10 ranges per channel and empty map {} rejected (use { [channelId]: [] } to unsubscribe)
        expect(
            validateGuildSubscriptions({
                "100": { memberListChannels: { "200": Array.from({ length: 11 }, () => [0, 9] as const) } },
            }),
        ).toHaveProperty("detail.constraint", "length")
        expect(validateGuildSubscriptions({ "100": { memberListChannels: {} } })).toHaveProperty(
            "detail.constraint",
            "required",
        )
        // >50 channels per guild
        const tooManyChannels = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [String(i + 1), [[0, 9]]]))
        expect(validateGuildSubscriptions({ "100": { memberListChannels: tooManyChannels } })).toHaveProperty(
            "detail.constraint",
            "length",
        )
        // syncNonce and memberListOps validation
        expect(validateGuildSubscriptions({ "100": { syncNonce: 1.5 } })).toHaveProperty("detail.constraint", "range")
        expect(validateGuildSubscriptions({ "100": { syncNonce: "1" } })).toHaveProperty("detail.constraint", "type")
        expect(validateGuildSubscriptions({ "100": { memberListOps: 2 } })).toHaveProperty(
            "detail.constraint",
            "allowedValue",
        )
        // >1,000 members and duplicate member IDs
        expect(
            validateGuildSubscriptions({ "100": { members: Array.from({ length: 1_001 }, (_, i) => String(i + 1)) } }),
        ).toHaveProperty("detail.constraint", "length")
        expect(validateGuildSubscriptions({ "100": { members: ["300", "300"] } })).toHaveProperty(
            "detail.constraint",
            "unique",
        )
        // >10 threadMemberLists and duplicate thread IDs
        expect(
            validateGuildSubscriptions({
                "100": { threadMemberLists: Array.from({ length: 11 }, (_, i) => String(i + 1)) },
            }),
        ).toHaveProperty("detail.constraint", "length")
        expect(validateGuildSubscriptions({ "100": { threadMemberLists: ["400", "400"] } })).toHaveProperty(
            "detail.constraint",
            "unique",
        )
        // stageAudience: >1 stage channel, empty map {} rejected, >3 ranges per stage channel
        expect(
            validateGuildSubscriptions({
                "100": { stageAudience: { "500": [[0, 9]], "501": [[0, 9]] } },
            }),
        ).toHaveProperty("detail.constraint", "length")
        expect(validateGuildSubscriptions({ "100": { stageAudience: {} } })).toHaveProperty(
            "detail.constraint",
            "required",
        )
        expect(
            validateGuildSubscriptions({
                "100": { stageAudience: { "500": Array.from({ length: 4 }, () => [0, 9] as const) } },
            }),
        ).toHaveProperty("detail.constraint", "length")
        // stageAudience: range span > 99 and end > 100_000
        expect(validateGuildSubscriptions({ "100": { stageAudience: { "500": [[0, 100]] } } })).toHaveProperty(
            "detail.constraint",
            "range",
        )
        expect(validateGuildSubscriptions({ "100": { stageAudience: { "500": [[99_950, 100_001]] } } })).toHaveProperty(
            "detail.constraint",
            "range",
        )
        // stageAudience: invalid stage channel ID and non-object
        expect(validateGuildSubscriptions({ "100": { stageAudience: { bad: [[0, 9]] } } })).toHaveProperty(
            "detail.constraint",
            "format",
        )
        expect(
            validateGuildSubscriptions({ "100": { stageAudience: [] as unknown as Record<string, never> } }),
        ).toHaveProperty("detail.constraint", "type")
        // stageWatch: >2 stage channel IDs, duplicate stage channel IDs, invalid ID and non-array
        expect(validateGuildSubscriptions({ "100": { stageWatch: ["500", "501", "502"] } })).toHaveProperty(
            "detail.constraint",
            "length",
        )
        expect(validateGuildSubscriptions({ "100": { stageWatch: ["500", "500"] } })).toHaveProperty(
            "detail.constraint",
            "unique",
        )
        expect(validateGuildSubscriptions({ "100": { stageWatch: ["not-a-snowflake"] } })).toHaveProperty(
            "detail.constraint",
            "format",
        )
        expect(validateGuildSubscriptions({ "100": { stageWatch: "500" as unknown as string[] } })).toHaveProperty(
            "detail.constraint",
            "type",
        )
        // Single-community payload > 16,384 bytes (900 long snowflake IDs in one community exceeds 16 KiB)
        expect(
            validateGuildSubscriptions({
                "100": {
                    members: Array.from({ length: 900 }, (_, i) => `1234567890123456${String(i).padStart(3, "0")}`),
                },
            }),
        ).toHaveProperty("detail.constraint", "size")
    })

    test("updateSubscriptionsOperation routes guilds per owning shard and validates all shards before sending", async () => {
        // Guild 0 (shard 0) and guild (1n << 22n) = 4194304 (shard 1) across 2 shards
        const shard0Guild = "100"
        const shard1Guild = String(1n << 22n)

        const { host, sent } = makeGatewayHost({ 0: "Connected", 1: "Connected" }, 2)
        await Effect.runPromise(
            updateSubscriptionsOperation(host, {
                [shard0Guild]: { active: true },
                [shard1Guild]: { typing: false },
            }),
        )
        expect(sent).toHaveLength(2)
        expect(sent).toContainEqual({
            shardId: 0,
            op: Opcode.memberSubscriptions,
            d: { subscriptions: { [shard0Guild]: { active: true } } },
        })
        expect(sent).toContainEqual({
            shardId: 1,
            op: Opcode.memberSubscriptions,
            d: { subscriptions: { [shard1Guild]: { typing: false } } },
        })

        // If shard 1 is not ready, nothing is sent to shard 0 either
        const partial = makeGatewayHost({ 0: "Connected", 1: "Recovering" }, 2)
        const exit = await Effect.runPromiseExit(
            updateSubscriptionsOperation(partial.host, {
                [shard0Guild]: { active: true },
                [shard1Guild]: { typing: false },
            }),
        )
        expect(Exit.isFailure(exit)).toBe(true)
        expect(partial.sent).toHaveLength(0)

        // Two communities on separate shards with ~12 KiB each (combined ~24 KiB > 16 KiB) pass per-shard ceiling
        const twelveKbMembers = (prefix: string) =>
            Array.from({ length: 550 }, (_, i) => `${prefix}23456789012345${String(i).padStart(3, "0")}`)
        const splitHost = makeGatewayHost({ 0: "Connected", 1: "Connected" }, 2)
        await Effect.runPromise(
            updateSubscriptionsOperation(splitHost.host, {
                [shard0Guild]: { members: twelveKbMembers("1") },
                [shard1Guild]: { members: twelveKbMembers("2") },
            }),
        )
        expect(splitHost.sent).toHaveLength(2)

        // Two communities on the SAME shard totaling > 16 KiB fail with size before sending to any shard
        const shard0GuildB = "200"
        const combinedOverflow = makeGatewayHost({ 0: "Connected", 1: "Connected" }, 2)
        const overflowExit = await Effect.runPromiseExit(
            updateSubscriptionsOperation(combinedOverflow.host, {
                [shard0Guild]: { members: twelveKbMembers("1") },
                [shard0GuildB]: { members: twelveKbMembers("2") },
                [shard1Guild]: { active: true },
            }),
        )
        expect(Exit.isFailure(overflowExit)).toBe(true)
        if (Exit.isFailure(overflowExit)) {
            expect(overflowExit.cause.reasons[0]).toMatchObject({
                _tag: "Fail",
                error: {
                    _tag: "GatewaySendError",
                    reason: "input",
                    shardId: 0,
                    inputValidation: { path: "subscriptions", constraint: "size" },
                },
            })
        }
        expect(combinedOverflow.sent).toHaveLength(0)
    })
})
