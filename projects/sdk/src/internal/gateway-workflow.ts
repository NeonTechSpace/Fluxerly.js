/**
 * Typed gateway command workflows: Opcode 28 REQUEST_FORUM_UNREADS and full opcode 14 LAZY_REQUEST.
 * Invariant: Caller inputs are validated and copied once before touching any shard, every upstream Fluxer bound and
 * the 16,384-byte client payload ceiling are enforced locally, and multi-guild opcode 14 updates verify shard
 * ownership and readiness across every referenced community before handing any frame to a socket.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Effect from "effect/Effect"
import type { ConnectionState } from "#sdk/client"
import { ClientClosedError } from "#sdk/errors"
import {
    GatewaySendError,
    MemberListOps,
    type ForumUnreadsRequest,
    type GatewaySendFailure,
    type GuildSubscriptionsInput,
    type MemberListOpsMode,
} from "#sdk/gateway"
import { InputValidationFailure, inputValidationFailure, unsupportedKeyFailure } from "#sdk/input-validation"
import { fieldsOnce, inputGatewayId, record } from "./decode/primitives.js"
import { readCaller, suspendMarked } from "./defects.js"
import { mapFailureCause } from "./effect-failures.js"
import { isSubmitFailure, type SubmitFailure } from "./gateway/commands.js"
import type { GatewayGuildSubscription, GatewayGuildSubscriptions } from "./presence.js"
import { maxClientPayloadBytes, Opcode } from "./protocol/gateway.js"
import { guildShardId } from "./sharding.js"
import { validateForumUnreadsRequest } from "./thread-events.js"

/** Upstream Fluxer opcode 14 Lazy Request limits */
const maxSubscriptionChannelsPerGuild = 50
const maxSubscriptionRangesPerChannel = 10
const maxSubscriptionRangeEnd = 100_000
const maxSubscriptionRangeSpan = 99
const maxSubscriptionMembersPerGuild = 1_000
const maxFocusedChannelsPerGuild = 2
const maxSubscriptionThreadMemberListsPerGuild = 10
const maxSubscriptionStageAudienceChannelsPerGuild = 1
const maxSubscriptionStageAudienceRangesPerChannel = 3
const maxSubscriptionStageWatchPerGuild = 2

const subscriptionFields = [
    "active",
    "sync",
    "syncNonce",
    "typing",
    "memberListChannels",
    "memberListOps",
    "members",
    "focusedChannelId",
    "threads",
    "threadMemberLists",
    "stageAudience",
    "stageWatch",
] as const

/** Minimal client capabilities required to submit typed gateway commands */
export interface GatewayWorkflowHost {
    readonly state: {
        readonly closingOrClosed: () => boolean
        readonly plan: { readonly totalShards: number } | undefined
        readonly shards: ReadonlyMap<
            number,
            {
                readonly state: ConnectionState
                readonly submit:
                    | ((
                          op: number,
                          d: unknown,
                          sent?: () => void,
                          logApplication?: boolean,
                      ) => Effect.Effect<void, SubmitFailure>)
                    | undefined
            }
        >
    }
}

function validateGatewayOptions(options: unknown, allowSignal: boolean): InputValidationFailure | undefined {
    if (options === undefined) return undefined
    if (!record(options)) return inputValidationFailure("options", "type", "Gateway command options must be an object")
    return unsupportedKeyFailure(options, allowSignal ? ["signal"] : [], "options", "the gateway command options")
}

function validateOptionalBoolean(value: unknown, path: string): boolean | undefined | InputValidationFailure {
    if (value === undefined) return undefined
    if (typeof value !== "boolean") return inputValidationFailure(path, "type", `The option ${path} must be a boolean`)
    return value
}

function validateChannelRangeMap(
    value: unknown,
    prefix: string,
    limits: {
        readonly maxChannels: number
        readonly maxRanges: number
        readonly mapLabel: string
        readonly channelLimitLabel: string
        readonly rangeLabel: string
    },
): Readonly<Record<string, readonly (readonly [number, number])[]>> | InputValidationFailure {
    if (!record(value))
        return inputValidationFailure(prefix, "type", `${limits.mapLabel} must be an object keyed by channel ID`)
    const entries = Object.entries(value)
    // Fluxer doc/code disagreement at 303b2e97: gateway/commands.md describes an empty object `{}` as dropping a
    // stage_audience subscription, while Fluxer's server code (member_list/audience_list.gleam and lazy request
    // decoding) unsubscribes a channel via `{ [channelId]: [] }` and does not treat `{}` as a clear. Reject `{}`
    // locally and accept `{ [channelId]: [] }` for both memberListChannels and stageAudience
    if (entries.length === 0)
        return inputValidationFailure(
            prefix,
            "required",
            `${limits.mapLabel} must include at least one channel entry. Pass { [channelId]: [] } to unsubscribe from a channel`,
        )
    if (entries.length > limits.maxChannels)
        return inputValidationFailure(
            prefix,
            "length",
            `A community subscription can include at most ${limits.maxChannels} ${limits.channelLimitLabel}`,
        )
    const channels: Record<string, readonly (readonly [number, number])[]> = {}
    for (const [rawChannelId, rawRanges] of entries) {
        const channelId = inputGatewayId(rawChannelId)
        if (channelId === undefined)
            return inputValidationFailure(
                `${prefix}.${rawChannelId}`,
                "format",
                "Channel IDs must be positive canonical decimal strings no greater than 9223372036854775807, because JavaScript numbers cannot hold Fluxer IDs exactly",
            )
        if (Object.hasOwn(channels, channelId))
            return inputValidationFailure(`${prefix}.${channelId}`, "unique", "Channel IDs must be unique")
        if (!Array.isArray(rawRanges))
            return inputValidationFailure(
                `${prefix}.${channelId}`,
                "type",
                `${limits.rangeLabel} for a channel must be an array of [start, end] pairs`,
            )
        if (rawRanges.length > limits.maxRanges)
            return inputValidationFailure(
                `${prefix}.${channelId}`,
                "length",
                `Each channel can subscribe to at most ${limits.maxRanges} ${limits.rangeLabel.toLowerCase()}`,
            )
        const ranges: Array<readonly [number, number]> = []
        for (let index = 0; index < rawRanges.length; index++) {
            const pair: unknown = rawRanges[index]
            if (!Array.isArray(pair) || pair.length !== 2)
                return inputValidationFailure(
                    `${prefix}.${channelId}[${index}]`,
                    "format",
                    `Each range in ${limits.rangeLabel.toLowerCase()} must be a two-element [start, end] tuple`,
                )
            const [start, end] = pair as [unknown, unknown]
            if (
                typeof start !== "number" ||
                !Number.isSafeInteger(start) ||
                typeof end !== "number" ||
                !Number.isSafeInteger(end)
            )
                return inputValidationFailure(
                    `${prefix}.${channelId}[${index}]`,
                    "type",
                    `${limits.rangeLabel} bounds must be safe integers`,
                )
            if (start < 0 || end < start || end > maxSubscriptionRangeEnd || end - start > maxSubscriptionRangeSpan)
                return inputValidationFailure(
                    `${prefix}.${channelId}[${index}]`,
                    "range",
                    `${limits.rangeLabel} must satisfy 0 <= start <= end <= ${maxSubscriptionRangeEnd} and end - start <= ${maxSubscriptionRangeSpan}`,
                )
            ranges.push(Object.freeze([start, end] as const))
        }
        channels[channelId] = Object.freeze(ranges)
    }
    return Object.freeze(channels)
}

function validateSnowflakeArray(
    value: unknown,
    path: string,
    maxLength: number,
    label: string,
): readonly string[] | InputValidationFailure {
    if (!Array.isArray(value))
        return inputValidationFailure(path, "type", `${label} must be an array of decimal ID strings`)
    if (value.length > maxLength)
        return inputValidationFailure(path, "length", `${label} can include at most ${maxLength} IDs per community`)
    const out: string[] = []
    const seen = new Set<string>()
    for (let index = 0; index < value.length; index++) {
        const raw: unknown = value[index]
        const id = inputGatewayId(raw)
        if (id === undefined)
            return inputValidationFailure(
                `${path}[${index}]`,
                typeof raw === "string" ? "format" : "type",
                "IDs must be positive canonical decimal strings no greater than 9223372036854775807, because JavaScript numbers cannot hold Fluxer IDs exactly",
            )
        if (seen.has(id)) return inputValidationFailure(`${path}[${index}]`, "unique", `${label} must be unique`)
        seen.add(id)
        out.push(id)
    }
    return Object.freeze(out)
}

function validateOptional<T>(
    value: unknown,
    validate: (present: unknown) => T | InputValidationFailure,
): T | undefined | InputValidationFailure {
    return value === undefined ? undefined : validate(value)
}

function validateOptionalSyncNonce(value: unknown, path: string): number | undefined | InputValidationFailure {
    if (value === undefined) return undefined
    if (typeof value !== "number" || !Number.isSafeInteger(value))
        return inputValidationFailure(
            path,
            typeof value === "number" ? "range" : "type",
            `The option ${path} must be a safe integer`,
        )
    return value
}

function validateOptionalMemberListOps(
    value: unknown,
    path: string,
): MemberListOpsMode | undefined | InputValidationFailure {
    if (value === undefined) return undefined
    if (typeof value !== "number")
        return inputValidationFailure(
            path,
            "type",
            `The option ${path} must be MemberListOps.Sync (0) or MemberListOps.Ordered (1)`,
        )
    if (value !== MemberListOps.Sync && value !== MemberListOps.Ordered)
        return inputValidationFailure(
            path,
            "allowedValue",
            `The option ${path} must be MemberListOps.Sync (0) or MemberListOps.Ordered (1)`,
        )
    return value
}

function focusedChannelId(value: unknown, path: string): string | InputValidationFailure {
    const parsed = inputGatewayId(value)
    if (parsed === undefined)
        return inputValidationFailure(
            path,
            typeof value === "string" ? "format" : "type",
            "Each focused channel ID must be a positive canonical decimal string no greater than 9223372036854775807",
        )
    return parsed
}

function validateOptionalFocusedChannel(
    value: unknown,
    path: string,
): GatewayGuildSubscription["focused_channel_id"] | InputValidationFailure {
    if (value === undefined || value === null) return value
    if (!Array.isArray(value)) return focusedChannelId(value, path)
    // Fluxer's guild/subscriptions/unified.gleam selects the first two unique IDs before checking visibility.
    // An unreadable channel therefore cannot be replaced with a later entry from the same list
    const focus: string[] = []
    for (let index = 0; index < value.length && focus.length < maxFocusedChannelsPerGuild; index++) {
        const id = focusedChannelId(value[index], `${path}[${index}]`)
        if (id instanceof InputValidationFailure) return id
        if (!focus.includes(id)) focus.push(id)
    }
    return Object.freeze(focus)
}

function validateGuildSubscriptionEntry(
    guildId: string,
    rawEntry: unknown,
): GatewayGuildSubscription | InputValidationFailure {
    if (!record(rawEntry))
        return inputValidationFailure(
            `subscriptions.${guildId}`,
            "type",
            "Each community subscription must be an object",
        )
    const unsupported = unsupportedKeyFailure(
        rawEntry,
        subscriptionFields,
        `subscriptions.${guildId}`,
        "the community subscription",
    )
    if (unsupported) return unsupported
    const read = fieldsOnce(rawEntry)
    const checks: ReadonlyArray<readonly [keyof GatewayGuildSubscription, () => unknown]> = [
        ["active", () => validateOptionalBoolean(read("active"), `subscriptions.${guildId}.active`)],
        ["sync", () => validateOptionalBoolean(read("sync"), `subscriptions.${guildId}.sync`)],
        ["sync_nonce", () => validateOptionalSyncNonce(read("syncNonce"), `subscriptions.${guildId}.syncNonce`)],
        ["typing", () => validateOptionalBoolean(read("typing"), `subscriptions.${guildId}.typing`)],
        [
            "member_list_channels",
            () =>
                validateOptional(read("memberListChannels"), (raw) =>
                    validateChannelRangeMap(raw, `subscriptions.${guildId}.memberListChannels`, {
                        maxChannels: maxSubscriptionChannelsPerGuild,
                        maxRanges: maxSubscriptionRangesPerChannel,
                        mapLabel: "Channel member-list subscriptions",
                        channelLimitLabel: "member-list channels",
                        rangeLabel: "Member-list ranges",
                    }),
                ),
        ],
        [
            "member_list_ops",
            () => validateOptionalMemberListOps(read("memberListOps"), `subscriptions.${guildId}.memberListOps`),
        ],
        [
            "members",
            () =>
                validateOptional(read("members"), (raw) =>
                    validateSnowflakeArray(
                        raw,
                        `subscriptions.${guildId}.members`,
                        maxSubscriptionMembersPerGuild,
                        "Subscribed member IDs",
                    ),
                ),
        ],
        [
            "focused_channel_id",
            () => validateOptionalFocusedChannel(read("focusedChannelId"), `subscriptions.${guildId}.focusedChannelId`),
        ],
        ["threads", () => validateOptionalBoolean(read("threads"), `subscriptions.${guildId}.threads`)],
        [
            "thread_member_lists",
            () =>
                validateOptional(read("threadMemberLists"), (raw) =>
                    validateSnowflakeArray(
                        raw,
                        `subscriptions.${guildId}.threadMemberLists`,
                        maxSubscriptionThreadMemberListsPerGuild,
                        "Thread member list IDs",
                    ),
                ),
        ],
        [
            "stage_audience",
            () =>
                validateOptional(read("stageAudience"), (raw) =>
                    validateChannelRangeMap(raw, `subscriptions.${guildId}.stageAudience`, {
                        maxChannels: maxSubscriptionStageAudienceChannelsPerGuild,
                        maxRanges: maxSubscriptionStageAudienceRangesPerChannel,
                        mapLabel: "Stage audience subscriptions",
                        channelLimitLabel: "stage audience channel",
                        rangeLabel: "Stage audience ranges",
                    }),
                ),
        ],
        [
            "stage_watch",
            () =>
                validateOptional(read("stageWatch"), (raw) =>
                    validateSnowflakeArray(
                        raw,
                        `subscriptions.${guildId}.stageWatch`,
                        maxSubscriptionStageWatchPerGuild,
                        "Watched stage channel IDs",
                    ),
                ),
        ],
    ]
    const wire: Record<string, unknown> = {}
    for (const [wireKey, validateField] of checks) {
        const fieldValue = validateField()
        if (fieldValue instanceof InputValidationFailure) return fieldValue
        if (fieldValue !== undefined) wire[wireKey] = fieldValue
    }
    if (Object.keys(wire).length === 0)
        return inputValidationFailure(
            `subscriptions.${guildId}`,
            "required",
            "Each community subscription must set at least one subscription option",
        )
    return Object.freeze(wire as GatewayGuildSubscription)
}

function exceedsSubscriptionFrameLimit(payload: GatewayGuildSubscriptions): boolean {
    return Buffer.byteLength(JSON.stringify({ op: Opcode.memberSubscriptions, d: payload })) > maxClientPayloadBytes
}

/** Validate and freeze a full 10-field opcode 14 LAZY_REQUEST payload, enforcing all upstream bounds */
export function validateGuildSubscriptions(value: unknown): GatewayGuildSubscriptions | InputValidationFailure {
    if (!record(value))
        return inputValidationFailure(
            "subscriptions",
            "type",
            "Gateway subscriptions must be an object keyed by community ID",
        )
    const entries = Object.entries(value)
    if (entries.length === 0)
        return inputValidationFailure(
            "subscriptions",
            "required",
            "Gateway subscriptions must include at least one community",
        )
    const subscriptions: Record<string, GatewayGuildSubscription> = {}
    for (const [rawGuildId, rawEntry] of entries) {
        const guildId = inputGatewayId(rawGuildId)
        if (guildId === undefined)
            return inputValidationFailure(
                `subscriptions.${rawGuildId}`,
                "format",
                "Guild IDs must be positive canonical decimal strings no greater than 9223372036854775807, because JavaScript numbers cannot hold Fluxer IDs exactly",
            )
        if (Object.hasOwn(subscriptions, guildId))
            return inputValidationFailure(
                `subscriptions.${guildId}`,
                "unique",
                "Guild IDs in gateway subscriptions must be unique",
            )
        const wire = validateGuildSubscriptionEntry(guildId, rawEntry)
        if (wire instanceof InputValidationFailure) return wire
        if (exceedsSubscriptionFrameLimit({ subscriptions: { [guildId]: wire } }))
            return inputValidationFailure(
                `subscriptions.${guildId}`,
                "size",
                "Each community's gateway subscriptions payload must encode to at most 16,384 UTF-8 bytes with its opcode",
            )
        subscriptions[guildId] = wire
    }
    return Object.freeze({ subscriptions: Object.freeze(subscriptions) })
}

/** Validate and submit one opcode 28 REQUEST_FORUM_UNREADS command on the community's owning shard */
export function requestForumUnreadsOperation(
    host: GatewayWorkflowHost,
    input: ForumUnreadsRequest,
    options?: unknown,
    allowSignal = false,
): Effect.Effect<void, GatewaySendFailure> {
    return suspendMarked((): Effect.Effect<void, GatewaySendFailure> => {
        if (host.state.closingOrClosed()) return Effect.fail(new ClientClosedError())
        const payload = readCaller(() => validateForumUnreadsRequest(input))
        if (payload instanceof InputValidationFailure)
            return Effect.fail(
                new GatewaySendError({
                    reason: "input",
                    opcode: Opcode.requestForumUnreads,
                    inputValidation: payload.detail,
                }),
            )
        const optionError = readCaller(() => validateGatewayOptions(options, allowSignal))
        if (optionError)
            return Effect.fail(
                new GatewaySendError({
                    reason: "input",
                    opcode: Opcode.requestForumUnreads,
                    inputValidation: optionError.detail,
                }),
            )
        if (host.state.plan === undefined)
            return Effect.fail(new GatewaySendError({ reason: "notReady", opcode: Opcode.requestForumUnreads }))
        const shardId = guildShardId(payload.guild_id, host.state.plan.totalShards)
        const shard = host.state.shards.get(shardId)
        if (!shard)
            return Effect.fail(
                new GatewaySendError({ reason: "notOwned", shardId, opcode: Opcode.requestForumUnreads }),
            )
        if (shard.state !== "Connected" || shard.submit === undefined)
            return Effect.fail(
                new GatewaySendError({ reason: "notReady", shardId, opcode: Opcode.requestForumUnreads }),
            )
        return shard.submit(Opcode.requestForumUnreads, payload, undefined, false).pipe(
            mapFailureCause(isSubmitFailure, (reason): GatewaySendFailure => {
                if (reason === "busy")
                    return new GatewaySendError({ reason: "busy", shardId, opcode: Opcode.requestForumUnreads })
                return host.state.closingOrClosed()
                    ? new ClientClosedError()
                    : new GatewaySendError({ reason: "notReady", shardId, opcode: Opcode.requestForumUnreads })
            }),
        )
    })
}

/** Validate and submit one or more shard-routed opcode 14 LAZY_REQUEST commands */
export function updateSubscriptionsOperation(
    host: GatewayWorkflowHost,
    subscriptions: GuildSubscriptionsInput,
    options?: unknown,
    allowSignal = false,
): Effect.Effect<void, GatewaySendFailure> {
    return suspendMarked((): Effect.Effect<void, GatewaySendFailure> => {
        if (host.state.closingOrClosed()) return Effect.fail(new ClientClosedError())
        const payload = readCaller(() => validateGuildSubscriptions(subscriptions))
        if (payload instanceof InputValidationFailure)
            return Effect.fail(
                new GatewaySendError({
                    reason: "input",
                    opcode: Opcode.memberSubscriptions,
                    inputValidation: payload.detail,
                }),
            )
        const optionError = readCaller(() => validateGatewayOptions(options, allowSignal))
        if (optionError)
            return Effect.fail(
                new GatewaySendError({
                    reason: "input",
                    opcode: Opcode.memberSubscriptions,
                    inputValidation: optionError.detail,
                }),
            )
        if (host.state.plan === undefined)
            return Effect.fail(new GatewaySendError({ reason: "notReady", opcode: Opcode.memberSubscriptions }))

        // Group entries by owning shard, enforce the 16,384-byte ceiling per shard frame and verify every shard is owned and Connected before sending any frame
        const entriesByShard = new Map<number, Record<string, GatewayGuildSubscription>>()
        for (const [guildId, entry] of Object.entries(payload.subscriptions)) {
            const shardId = guildShardId(guildId, host.state.plan.totalShards)
            let entries = entriesByShard.get(shardId)
            if (!entries) {
                entries = {}
                entriesByShard.set(shardId, entries)
            }
            entries[guildId] = entry
        }

        const slices = new Map<number, GatewayGuildSubscriptions>()
        for (const [shardId, entries] of entriesByShard) {
            const slice: GatewayGuildSubscriptions = Object.freeze({ subscriptions: Object.freeze(entries) })
            if (exceedsSubscriptionFrameLimit(slice))
                return Effect.fail(
                    new GatewaySendError({
                        reason: "input",
                        shardId,
                        opcode: Opcode.memberSubscriptions,
                        inputValidation: inputValidationFailure(
                            "subscriptions",
                            "size",
                            "Each shard's gateway subscriptions payload must encode to at most 16,384 UTF-8 bytes with its opcode",
                        ).detail,
                    }),
                )
            slices.set(shardId, slice)
        }

        const sends: Effect.Effect<void, GatewaySendFailure>[] = []
        for (const [shardId, slice] of slices) {
            const shard = host.state.shards.get(shardId)
            if (!shard)
                return Effect.fail(
                    new GatewaySendError({ reason: "notOwned", shardId, opcode: Opcode.memberSubscriptions }),
                )
            if (shard.state !== "Connected" || shard.submit === undefined)
                return Effect.fail(
                    new GatewaySendError({ reason: "notReady", shardId, opcode: Opcode.memberSubscriptions }),
                )
            const submit = shard.submit
            sends.push(
                submit(Opcode.memberSubscriptions, slice, undefined, false).pipe(
                    mapFailureCause(isSubmitFailure, (reason): GatewaySendFailure => {
                        if (reason === "busy")
                            return new GatewaySendError({
                                reason: "busy",
                                shardId,
                                opcode: Opcode.memberSubscriptions,
                            })
                        return host.state.closingOrClosed()
                            ? new ClientClosedError()
                            : new GatewaySendError({
                                  reason: "notReady",
                                  shardId,
                                  opcode: Opcode.memberSubscriptions,
                              })
                    }),
                ),
            )
        }
        return Effect.forEach(sends, (send) => send, { discard: true })
    })
}
