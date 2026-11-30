/**
 * Message collector: Channel-scoped adapter over CollectorEngine with per-message deduplication.
 * Invariant: The channel is chosen before buffering, synchronous filters run apart from gateway decoding, and waiting messages and
 * saved results have separate limits without REST or cache reads. Internal lifecycle transitions are observed rather than the
 * coalescing state stream. A supplied guild ties the collector to that guild's shard and conflicting source events are discarded
 * before buffering, while a channel-only collector handles gaps on every shard. Progress work runs in a collector-owned fiber under
 * the client scope, client shutdown and registration-scope closure wait for it, and terminal cleanup releases listeners, timers,
 * queued payloads and callbacks, although application-held results may outlive it. Collectors never change subscription recovery,
 * and registration and remote sending are never atomic.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Effect from "effect/Effect"
import type * as Cause from "effect/Cause"
import type * as Deferred from "effect/Deferred"
import type { OperationOptions } from "#sdk/client"
import type { CollectorFailure, CollectorLimits, CollectorRegistrationError, CollectorResult } from "#sdk/collectors"
import { ConfigurationError } from "#sdk/errors"
import type { Message, MessageCore } from "#sdk/messages"
import type { ClientOwner } from "./client.js"
import {
    checkCollectorReady,
    CollectorEngine,
    readCollectorBudgets,
    validateCollectorGuildId,
    validateCollectorSignal,
    type CollectorConfig,
} from "./collector-engine.js"
import { inputId, record } from "./decode/primitives.js"
import { readInput, suspendMarked } from "./defects.js"
import type { LogicalScheduler } from "./logical-scheduler.js"
import { unsupportedKeyHint } from "./suggest.js"

interface Settings<M extends MessageCore> extends CollectorConfig<M> {
    readonly channelId: string
}

function settings<M extends MessageCore>(
    channelId: unknown,
    options: unknown,
    defaultApi: boolean,
): Settings<M> | ConfigurationError {
    const trimmedChannelId = inputId(channelId)
    if (trimmedChannelId === undefined)
        return new ConfigurationError(
            "channelId",
            "Channel ID must be a decimal string, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    const input = options === undefined ? {} : options
    if (!record(input)) return new ConfigurationError("collectorOptions", "Collector options must be an object")
    const budgets = {
        maxMessages: 1,
        maxBytes: 4_194_304,
        timeoutMs: 30_000,
        idleMs: undefined as number | undefined,
        maxPendingMessages: 256,
        maxPendingBytes: 4_194_304,
    }
    const supported = [...Object.keys(budgets), "guildId", "filter", "onMessage", ...(defaultApi ? ["signal"] : [])]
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
    if (input.onMessage !== undefined && typeof input.onMessage !== "function")
        return new ConfigurationError("onMessage", 'The collector option "onMessage" must be a function')
    const signal = validateCollectorSignal(input.signal)
    if (signal instanceof ConfigurationError) return signal
    return {
        channelId: trimmedChannelId,
        maxItems: budgets.maxMessages,
        maxBytes: budgets.maxBytes,
        timeoutMs: budgets.timeoutMs,
        idleMs: budgets.idleMs,
        maxPendingMessages: budgets.maxPendingMessages,
        maxPendingBytes: budgets.maxPendingBytes,
        ...(trimmedGuildId === undefined ? {} : { guildId: trimmedGuildId }),
        ...(input.filter === undefined ? {} : { filter: input.filter as (message: M) => boolean }),
        ...(signal === undefined ? {} : { signal: signal as NonNullable<OperationOptions["signal"]> }),
    }
}

/** One message collection backed by CollectorEngine. Completion releases its client registration */
export class MessageCollector<M extends MessageCore = Message> {
    readonly #engine: CollectorEngine<M, M, CollectorResult<M>, M>
    readonly closed: Deferred.Deferred<CollectorResult<M>, CollectorFailure>

    constructor(config: Settings<M>, logical: LogicalScheduler) {
        const ids = new Set<string>()
        const channelId = config.channelId
        const fields = { channelId }
        this.#engine = new CollectorEngine<M, M, CollectorResult<M>, M>(
            config,
            {
                timerName: "message collector",
                defaultEvent: "messageCreate",
                droppedMessage: "A full message collector ignored an event while its last callback finished",
                fields,
                // The channel in the message keeps equal failures of collectors in different channels apart
                failedMessage: (error) => `A message collector in channel ${channelId} failed: ${error.message}`,
                track: (owner) => owner.trackMessageCollector(this),
                listen: (owner, offer, shardId) => owner.events.listenMessages(channelId, offer, shardId),
                expand: (message) => [message],
                accept: (message) => !ids.has(message.id),
                onAccepted: (message) => void ids.add(message.id),
                onFinish: () => ids.clear(),
                buildResult: (messages, reason) => Object.freeze({ messages: Object.freeze(messages), reason }),
            },
            logical,
        )
        this.closed = this.#engine.closed
    }

    owns(fiberId: number): boolean {
        return this.#engine.owns(fiberId)
    }

    run<E, R>(owner: ClientOwner<M>, handler: (message: M) => Effect.Effect<unknown, E, R>) {
        return this.#engine.run(owner, handler)
    }

    start(owner: ClientOwner<M>) {
        this.#engine.start(owner)
    }

    stop() {
        this.#engine.stop()
    }

    fail(error: CollectorFailure, source?: { readonly cause?: Cause.Cause<unknown>; readonly item?: M }) {
        this.#engine.fail(error, source)
    }
}

export function collect<E = never, R = never, M extends MessageCore = Message>(
    owner: ClientOwner<M>,
    channelId: string,
    options?: CollectorLimits<M>,
    defaultApi = false,
    handler?: (message: M) => Effect.Effect<unknown, E, R>,
): Effect.Effect<MessageCollector<M>, CollectorRegistrationError, R> {
    return Effect.gen(function* () {
        const config = yield* readInput(() => settings<M>(channelId, options, defaultApi))
        if (config instanceof ConfigurationError) return yield* Effect.fail(config)
        yield* checkCollectorReady(owner, config)
        const collector = new MessageCollector<M>(config, owner.logical)
        if (handler) yield* collector.run(owner, handler)
        // The caller signal methods are marked reads, so their throws are application faults
        yield* suspendMarked(() => {
            collector.start(owner)
            return Effect.void
        })
        return collector
    })
}
