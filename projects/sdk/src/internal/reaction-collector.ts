/**
 * Reaction collector: Message-scoped adapter over CollectorEngine supporting single or multi-emoji filtering,
 * batch expansion and opt-in removal collection.
 * Invariant: The collector owns its queue, snapshots and scheduled work, and completion releases its client registration.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Effect from "effect/Effect"
import type * as Cause from "effect/Cause"
import type * as Deferred from "effect/Deferred"
import type { OperationOptions } from "#sdk/client"
import type {
    CollectorFailure,
    CollectorRegistrationError,
    ReactionCollectorLimits,
    ReactionCollectorResult,
} from "#sdk/collectors"
import { ConfigurationError } from "#sdk/errors"
import type { Message, MessageCore, MessageReference } from "#sdk/messages"
import type { MessageReaction, MessageReactionBatch, ReactionEmojiInput } from "#sdk/reactions"
import type { ClientOwner } from "./client.js"
import {
    checkCollectorReady,
    CollectorEngine,
    readCollectorBudgets,
    validateCollectorGuildId,
    validateCollectorSignal,
    type CollectorConfig,
} from "./collector-engine.js"
import { record } from "./decode/primitives.js"
import { readInput, suspendMarked } from "./defects.js"
import type { LogicalScheduler } from "./logical-scheduler.js"
import { snapshotReference } from "./message.js"
import { matchesResolvedEmoji, resolveReactionEmoji, type ResolvedReactionEmoji } from "./reactions.js"
import { unsupportedKeyHint } from "./suggest.js"

interface Settings extends CollectorConfig<MessageReaction> {
    readonly emojis?: readonly ResolvedReactionEmoji[]
    readonly includeRemovals: boolean
}

const emojiHint =
    'Pass a Unicode emoji such as "👍", custom markup such as "<:name:123>", an object such as { id, name }, or a nonempty array of them'

function resolveCollectorEmojis(value: unknown): readonly ResolvedReactionEmoji[] | ConfigurationError {
    if (Array.isArray(value)) {
        if (value.length === 0)
            return new ConfigurationError("emoji", "Collector emoji list must not be empty", { hint: emojiHint })
        for (let index = 0; index < value.length; index += 1)
            if (!Object.hasOwn(value, index))
                return new ConfigurationError("emoji", "Collector emoji list must not have empty slots", {
                    hint: emojiHint,
                })
        for (const key of Reflect.ownKeys(value)) {
            if (key === "length") continue
            if (typeof key !== "string" || !/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)
                return new ConfigurationError(
                    "emoji",
                    "Collector emoji list must be a plain array without extra properties",
                    { hint: emojiHint },
                )
        }
        const resolved: ResolvedReactionEmoji[] = []
        for (let index = 0; index < value.length; index += 1) {
            const entry = resolveReactionEmoji(value[index] as ReactionEmojiInput)
            if (entry === undefined)
                return new ConfigurationError(
                    "emoji",
                    "Collector emoji must be Unicode, custom emoji markup or an emoji identity",
                    { hint: emojiHint },
                )
            resolved.push(entry)
        }
        return Object.freeze(resolved)
    }
    const single = resolveReactionEmoji(value as ReactionEmojiInput)
    if (single === undefined)
        return new ConfigurationError(
            "emoji",
            "Collector emoji must be Unicode, custom emoji markup or an emoji identity",
            { hint: emojiHint },
        )
    return Object.freeze([single])
}

function settings(options: unknown, defaultApi: boolean): Settings | ConfigurationError {
    const input = options === undefined ? {} : options
    if (!record(input)) return new ConfigurationError("collectorOptions", "Collector options must be an object")
    const budgets = {
        maxReactions: 1,
        maxBytes: 4_194_304,
        timeoutMs: 30_000,
        idleMs: undefined as number | undefined,
        maxPendingMessages: 256,
        maxPendingBytes: 4_194_304,
    }
    const supported = [
        ...Object.keys(budgets),
        "guildId",
        "filter",
        "emoji",
        "includeRemovals",
        "onReaction",
        ...(defaultApi ? ["signal"] : []),
    ]
    const unsupported = Object.keys(input).find((key) => !supported.includes(key))
    if (unsupported !== undefined)
        return new ConfigurationError(
            "collectorOptions",
            `Unsupported collector option ${JSON.stringify(unsupported)}`,
            {
                hint: unsupportedKeyHint(unsupported, supported),
            },
        )
    const invalidBudget = readCollectorBudgets(input, budgets)
    if (invalidBudget) return invalidBudget
    if (input.filter !== undefined && typeof input.filter !== "function")
        return new ConfigurationError("filter", "Collector filter must be a function")
    const trimmedGuildId = validateCollectorGuildId(input.guildId)
    if (trimmedGuildId instanceof ConfigurationError) return trimmedGuildId
    const emojis = input.emoji === undefined ? undefined : resolveCollectorEmojis(input.emoji)
    if (emojis instanceof ConfigurationError) return emojis
    const includeRemovals = input.includeRemovals === undefined ? false : input.includeRemovals
    if (typeof includeRemovals !== "boolean")
        return new ConfigurationError("includeRemovals", 'The collector option "includeRemovals" must be true or false')
    if (input.onReaction !== undefined && typeof input.onReaction !== "function")
        return new ConfigurationError("onReaction", 'The collector option "onReaction" must be a function')
    const signal = validateCollectorSignal(input.signal)
    if (signal instanceof ConfigurationError) return signal
    return {
        maxItems: budgets.maxReactions,
        maxBytes: budgets.maxBytes,
        timeoutMs: budgets.timeoutMs,
        idleMs: budgets.idleMs,
        maxPendingMessages: budgets.maxPendingMessages,
        maxPendingBytes: budgets.maxPendingBytes,
        includeRemovals,
        ...(trimmedGuildId === undefined ? {} : { guildId: trimmedGuildId }),
        ...(emojis === undefined ? {} : { emojis }),
        ...(input.filter === undefined ? {} : { filter: input.filter as (reaction: MessageReaction) => boolean }),
        ...(signal === undefined ? {} : { signal: signal as NonNullable<OperationOptions["signal"]> }),
    }
}

/** One reaction collection backed by CollectorEngine. Completion releases its client registration */
export class ReactionCollector {
    readonly #engine: CollectorEngine<
        MessageReaction | MessageReactionBatch,
        MessageReaction,
        ReactionCollectorResult,
        MessageCore
    >
    readonly closed: Deferred.Deferred<ReactionCollectorResult, CollectorFailure>

    constructor(config: Settings, target: MessageReference, logical: LogicalScheduler) {
        const fields = { channelId: target.channelId, messageId: target.id }
        const { emojis, includeRemovals } = config
        this.#engine = new CollectorEngine<
            MessageReaction | MessageReactionBatch,
            MessageReaction,
            ReactionCollectorResult,
            MessageCore
        >(
            config,
            {
                timerName: "reaction collector",
                defaultEvent: "messageReactionAdd",
                droppedMessage: "A full reaction collector ignored an event while its last callback finished",
                fields,
                // The message in the text keeps equal failures of collectors on different messages apart
                failedMessage: (error) => `A reaction collector on message ${target.id} failed: ${error.message}`,
                track: (owner) => owner.trackReactionCollector(this),
                listen: (owner, offer, shardId) =>
                    owner.events.listenReactions(target, offer, shardId, includeRemovals),
                expand: (payload, event) => {
                    if ("reactions" in payload)
                        return payload.reactions.map((item) =>
                            Object.freeze({
                                id: payload.id,
                                channelId: payload.channelId,
                                ...(payload.guildId === undefined ? {} : { guildId: payload.guildId }),
                                ...item,
                                ...(includeRemovals ? { action: "add" as const } : {}),
                            }),
                        )
                    if (!includeRemovals) return [payload]
                    const action = event === "messageReactionRemove" ? ("remove" as const) : ("add" as const)
                    return [Object.freeze({ ...payload, action })]
                },
                accept: (reaction) =>
                    emojis === undefined || emojis.some((selector) => matchesResolvedEmoji(reaction.emoji, selector)),
                buildResult: (reactions, reason) => Object.freeze({ reactions: Object.freeze(reactions), reason }),
            },
            logical,
        )
        this.closed = this.#engine.closed
    }

    owns(fiberId: number): boolean {
        return this.#engine.owns(fiberId)
    }

    run<E, R, M extends MessageCore>(
        owner: ClientOwner<M>,
        handler: (reaction: MessageReaction) => Effect.Effect<unknown, E, R>,
    ) {
        return this.#engine.run(owner as unknown as ClientOwner<MessageCore>, handler)
    }

    start<M extends MessageCore>(owner: ClientOwner<M>) {
        this.#engine.start(owner as unknown as ClientOwner<MessageCore>)
    }

    stop() {
        this.#engine.stop()
    }

    fail(error: CollectorFailure, source?: { readonly cause?: Cause.Cause<unknown>; readonly item?: MessageReaction }) {
        this.#engine.fail(error, source)
    }
}

export function collectReactions<E = never, R = never, M extends MessageCore = Message>(
    owner: ClientOwner<M>,
    target: MessageReference,
    options?: ReactionCollectorLimits,
    defaultApi = false,
    handler?: (reaction: MessageReaction) => Effect.Effect<unknown, E, R>,
): Effect.Effect<ReactionCollector, CollectorRegistrationError, R> {
    return Effect.gen(function* () {
        const message = yield* readInput(() => snapshotReference(target))
        if (message === undefined)
            return yield* Effect.fail(
                new ConfigurationError("message", "Message reference must contain decimal id and channelId"),
            )
        const config = yield* readInput(() => settings(options, defaultApi))
        if (config instanceof ConfigurationError) return yield* Effect.fail(config)
        yield* checkCollectorReady(owner, config)
        const collector = new ReactionCollector(config, message, owner.logical)
        if (handler) yield* collector.run(owner, handler)
        // The caller signal methods are marked reads, so their throws are application faults
        yield* suspendMarked(() => {
            collector.start(owner)
            return Effect.void
        })
        return collector
    })
}
