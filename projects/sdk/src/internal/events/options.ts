/**
 * Event subscription options, partition keys, delivery envelopes and option validation.
 * Invariant: Unsupported option keys fail with ConfigurationError before closed-bus checks, option objects keep their
 * identity so callers can key side tables on them, and built-in partition keys resolve community or channel identifiers
 * deterministically per event type.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Effect from "effect/Effect"
import { ConfigurationError } from "#sdk/errors"
import type {
    EventBufferOptions,
    EventContext,
    EventMap,
    EventName,
    EventWaitOptions,
    EventWithContext,
    HandlerOptions,
    PreviousSnapshot,
} from "#sdk/events"
import type { Message, MessageCore } from "#sdk/messages"
import { maximumTimerMs } from "../clock.js"
import { record } from "../decode/primitives.js"
import { throwIfErr } from "../failures.js"
import type { ClientLogger } from "../logging.js"
import { withoutRejectionScope } from "../rejection-scope.js"
import { editDistance, unsupportedKeyHint } from "../suggest.js"

/** Where and when the client received an event, fixed when it accepted the event */
export interface Origin {
    readonly shardId: number
    /** The shard's session epoch when the event was accepted, so a later new session does not relabel a queued event */
    readonly sessionEpoch: number
    /** The client-wide number of the event, the same for every handler that receives it */
    readonly receipt: number
    /**
     * The cached snapshot the event replaced, shared by every handler. A queued event keeps it alive until delivered or
     * dropped, and it is not counted against maxPendingBytes, which counts received frame bytes
     */
    readonly previous?: unknown
}

/** One admitted event with the shard, its session epoch, receipt and the received frame size it arrived with */
export interface Delivery<A> extends Origin {
    readonly message: A
    readonly bytes: number
    /** Event name this delivery arrived under */
    readonly event: EventName
    /** Partition key of a partitioned handler, computed once when the event is admitted, or the failure computing it */
    readonly key?: string | { readonly failure: unknown }
}

/** Eviction bucket of events whose partition function failed, which share no key */
export const failedKeys = Symbol("failedPartitionKeys")
export type Group = string | typeof failedKeys
export const groupOf = (delivery: Delivery<unknown>): Group =>
    typeof delivery.key === "string" ? delivery.key : failedKeys

export type Limits = Required<Omit<HandlerOptions, "partition" | "hungHandlerMs">> & {
    readonly partition: HandlerOptions["partition"]
    readonly hungHandlerMs: number | undefined
}

/**
 * Default handler concurrency for a partitioned handler, so events of different keys can run side by side, and for a
 * messageCreate handler without a partition, because messages arrive in bursts and one slow callback must not stall
 * the next ones. Other handlers without a partition default to 1 and keep their receive order
 */
const parallelConcurrency = 8

/** Events whose own ID is the community they describe */
const guildSelfEvents: ReadonlySet<EventName> = new Set(["guildCreate", "guildUpdate", "guildDelete", "guildSync"])
/** Events whose own ID is the channel they describe, a thread being a channel */
const channelSelfEvents: ReadonlySet<EventName> = new Set([
    "guildChannelCreate",
    "guildChannelUpdate",
    "guildChannelDelete",
    "directMessageCreate",
    "directMessageUpdate",
    "directMessageDelete",
    "threadCreate",
    "threadUpdate",
    "threadDelete",
])

/**
 * The partition key of one event. The guild partition uses the community ID, else the channel ID, so direct messages are
 * ordered per conversation, and the channel partition uses the channel ID, else the community ID. A thread member
 * change's channel is its thread. An invite creation describes its destination in nested objects, so its community is
 * guild.id and its channel is channel.id, and a group invite has no community. An event with neither uses the empty
 * key, shared by all such events. A function's undefined also selects the empty key
 */
export function partitionKey(partition: NonNullable<Limits["partition"]>, event: EventName, payload: unknown): unknown {
    if (typeof partition === "function") return partition(payload as never)
    let guild: unknown
    let channel: unknown
    if (event === "inviteCreate") {
        const invite = payload as {
            readonly guild?: { readonly id?: unknown }
            readonly channel?: { readonly id?: unknown }
        }
        guild = invite.guild?.id
        channel = invite.channel?.id
    } else {
        const value = payload as {
            readonly id?: unknown
            readonly guildId?: unknown
            readonly channelId?: unknown
            readonly threadId?: unknown
        }
        guild = typeof value.guildId === "string" ? value.guildId : guildSelfEvents.has(event) ? value.id : undefined
        channel =
            typeof value.channelId === "string"
                ? value.channelId
                : typeof value.threadId === "string"
                  ? value.threadId
                  : channelSelfEvents.has(event)
                    ? value.id
                    : undefined
    }
    const key = partition === "guild" ? (guild ?? channel) : (channel ?? guild)
    return typeof key === "string" ? key : undefined
}

/** Frozen delivery details for a handler */
export function eventContext<K extends EventName, M extends MessageCore>(
    delivery: Delivery<unknown>,
): EventContext<K, M> {
    return Object.freeze({
        shardId: delivery.shardId,
        sessionEpoch: delivery.sessionEpoch,
        receipt: delivery.receipt,
        receivedBytes: delivery.bytes,
        previous: delivery.previous as PreviousSnapshot<K, M>,
    })
}

/** Frozen payload and EventContext pair for context-bearing subscriptions */
export function eventWithContext<K extends EventName, M extends MessageCore>(
    delivery: Delivery<EventMap<M>[K]>,
): EventWithContext<K, M> {
    return Object.freeze({
        payload: delivery.message,
        context: eventContext<K, M>(delivery),
    }) as unknown as EventWithContext<K, M>
}

/** Identity and logging for one event source, shared with its overflow records */
export interface SourceMeta {
    readonly event: EventName
    /** Listed event names for an onMany source. Absent for single-event sources */
    readonly events?: readonly EventName[]
    readonly id: string
    readonly logger: (() => ClientLogger | undefined) | undefined
    /** Whether overflow ends the source. Registrations report it separately */
    readonly managed: boolean
    /** Whether an SDK workflow opened the source for itself, rather than the application */
    readonly internal?: boolean
}

/** Names commonly guessed for a readiness event, compared in lowercase */
const readyNames: ReadonlySet<string> = new Set(["ready", "clientready", "onready", "connected"])

/** Explain an unsupported event name, suggesting the closest supported one. Event names are not sensitive */
export function unknownEventError(event: unknown, names: readonly string[]): ConfigurationError {
    if (typeof event !== "string" || event.length > 64)
        return new ConfigurationError("event", "Unsupported event name", {
            hint: "Use an event name such as messageCreate",
        })
    // Readiness is connection state, not a single client-wide event, so point to shardReady and startup lifecycle hooks
    if (readyNames.has(event.toLowerCase()))
        return new ConfigurationError("event", `Unknown event name ${JSON.stringify(event)}`, {
            hint: 'Fluxerly has no ready event. Subscribe to "shardReady" for per-shard READY metadata. runBot logs when the bot is connected, and its setup option runs startup work before the bot connects. With createClient, code after client.connect() runs once the bot is connected, and client.observeState reports each connection state',
        })
    let best: string | undefined
    let distance = Infinity
    for (const name of names) {
        const candidate = editDistance(event.toLowerCase(), name.toLowerCase())
        if (candidate < distance) {
            best = name
            distance = candidate
        }
    }
    const suggestion = best !== undefined && distance <= Math.max(2, Math.floor(event.length / 3)) ? best : undefined
    return new ConfigurationError("event", `Unknown event name ${JSON.stringify(event)}`, {
        hint: `${suggestion === undefined ? "" : `Did you mean ${JSON.stringify(suggestion)}? `}Event names are listed in EventMap, such as messageCreate and guildMemberAdd`,
    })
}

/** Narrow the two message-bearing dispatch names without treating other events as messages */
export function isMessageEvent<K extends EventName, M extends MessageCore>(
    event: K,
    _message: EventMap<M>[K],
): _message is EventMap<M>[K] & M {
    return event === "messageCreate" || event === "messageUpdate"
}

export type EventWaitSettings<K extends EventName, M extends MessageCore = Message> = {
    readonly buffer: EventBufferOptions
    readonly filter: ((event: EventMap<M>[K]) => boolean) | undefined
    readonly timeoutMs: number
}

export function eventWaitSettings<K extends EventName, M extends MessageCore = Message>(
    options: EventWaitOptions<K, M> | undefined,
    allowSignal: boolean,
): EventWaitSettings<K, M> | ConfigurationError {
    const input = options === undefined ? {} : options
    if (!record(input)) return new ConfigurationError("eventOptions", "Event wait options must be an object")
    const supported = [
        "filter",
        "timeoutMs",
        "maxPendingMessages",
        "maxPendingBytes",
        ...(allowSignal ? ["signal"] : []),
    ]
    const unsupported = Object.keys(input).find((key) => !supported.includes(key))
    if (unsupported !== undefined)
        return new ConfigurationError("eventOptions", `Unsupported event wait option ${JSON.stringify(unsupported)}`, {
            hint: unsupportedKeyHint(unsupported, supported),
        })
    // Read each option once, so the validated values are the ones the wait uses
    const timeoutInput = input.timeoutMs
    const timeoutMs = timeoutInput === undefined ? 30_000 : timeoutInput
    if (
        typeof timeoutMs !== "number" ||
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs <= 0 ||
        timeoutMs > maximumTimerMs
    )
        return new ConfigurationError(
            "timeoutMs",
            `The event wait option "timeoutMs" must be a positive safe integer of at most ${maximumTimerMs} ms`,
        )
    const filter = input.filter
    if (filter !== undefined && typeof filter !== "function")
        return new ConfigurationError("filter", 'The event wait option "filter" must be a function')
    const maxPendingMessages = input.maxPendingMessages
    const maxPendingBytes = input.maxPendingBytes
    return {
        buffer: {
            ...(maxPendingMessages === undefined ? {} : { maxPendingMessages }),
            ...(maxPendingBytes === undefined ? {} : { maxPendingBytes }),
        } as EventBufferOptions,
        filter: filter as ((event: EventMap<M>[K]) => boolean) | undefined,
        timeoutMs,
    }
}

/** Options a subscription accepts */
export const subscriptionOptionKeys: readonly string[] = ["maxPendingMessages", "maxPendingBytes", "includeContext"]

/** Options a handler registration accepts, including the hooks client.on reads before the bus opens its source */
export const handlerOptionKeys: readonly string[] = [
    "concurrency",
    "partition",
    "overflow",
    "maxPendingMessages",
    "maxPendingBytes",
    "hungHandlerMs",
    "onError",
    "partitionReady",
]

export function limits(
    event: EventName | readonly EventName[],
    options: unknown,
    defaultOverflow: Limits["overflow"],
    supported: readonly string[],
): Limits | ConfigurationError {
    if (options === undefined) options = {}
    if (!record(options)) return new ConfigurationError("eventOptions", "Event options must be an object")
    // A misspelled option would otherwise use its default without a word. The object itself is kept, not copied,
    // because a command router finds its report queue by this object's identity
    const unsupported = Object.keys(options).find((key) => !supported.includes(key))
    if (unsupported !== undefined)
        return new ConfigurationError("eventOptions", `Unsupported event option ${JSON.stringify(unsupported)}`, {
            hint: unsupportedKeyHint(unsupported, supported),
        })
    const includeContext = options.includeContext
    if (includeContext !== undefined && typeof includeContext !== "boolean")
        return new ConfigurationError("eventOptions", 'The event option "includeContext" must be a boolean')
    const partition = options.partition
    if (partition !== undefined && partition !== "guild" && partition !== "channel" && typeof partition !== "function")
        return new ConfigurationError(
            "partition",
            'The event option "partition" must be "guild", "channel" or a function',
        )
    const hungHandlerMs = options.hungHandlerMs
    if (
        hungHandlerMs !== undefined &&
        (typeof hungHandlerMs !== "number" ||
            !Number.isSafeInteger(hungHandlerMs) ||
            hungHandlerMs <= 0 ||
            hungHandlerMs > maximumTimerMs)
    )
        return new ConfigurationError(
            "hungHandlerMs",
            `The event option "hungHandlerMs" must be a positive safe integer of at most ${maximumTimerMs} ms`,
        )
    const hasMessageCreate = Array.isArray(event) ? event.includes("messageCreate") : event === "messageCreate"
    const defaults = {
        concurrency: partition === undefined && !hasMessageCreate ? 1 : parallelConcurrency,
        maxPendingMessages: 256,
        maxPendingBytes: 4_194_304,
    }
    for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
        const value = options[key]
        if (value !== undefined) {
            if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
                return new ConfigurationError(
                    key,
                    `The event option ${JSON.stringify(key)} must be a positive safe integer`,
                )
            defaults[key] = value
        }
    }
    const overflow = options.overflow ?? defaultOverflow
    if (overflow !== "stop" && overflow !== "dropOldest" && overflow !== "dropNewest")
        return new ConfigurationError(
            "overflow",
            'The event option "overflow" must be "stop", "dropOldest" or "dropNewest"',
        )
    return {
        ...defaults,
        overflow,
        partition: partition as Limits["partition"],
        hungHandlerMs: hungHandlerMs as number | undefined,
    }
}

/** Count events per name in arrival order for accurate per-event drop totals on multi-event sources */
export function countEvents(events: readonly EventName[]): Map<EventName, number> {
    const counts = new Map<EventName, number>()
    for (const event of events) counts.set(event, (counts.get(event) ?? 0) + 1)
    return counts
}

/**
 * A partitionReady hook in its Effect form, started with the key and a signal that aborts when the subscription stops.
 * The default API adapts its promise hook with defaultPartitionReady, and the Effect API passes its hook unchanged
 */
export type PartitionReady<E = unknown, R = never> = (key: string, signal: AbortSignal) => Effect.Effect<unknown, E, R>

/** Check a partitionReady hook against the registration's partition, returning the ConfigurationError for misuse */
export function partitionReadyError(hook: unknown, partition: unknown): ConfigurationError | undefined {
    if (hook === undefined) return undefined
    if (typeof hook !== "function")
        return new ConfigurationError("partitionReady", 'The option "partitionReady" must be a function')
    if (partition === undefined)
        return new ConfigurationError("partitionReady", 'The option "partitionReady" needs the option "partition"', {
            hint: 'Set partition to "guild", "channel" or a function, since the hook runs once per partition key',
        })
    return undefined
}

/**
 * Adapt a default-API partitionReady hook. It runs synchronously, so a hook that returns a plain value marks its key
 * ready with no extra turn. A returned or resolved Err result fails like a throw of its error
 */
export function defaultPartitionReady(hook: (key: string, signal: AbortSignal) => unknown): PartitionReady {
    return (key, signal) =>
        // @effect-diagnostics-next-line unknownInEffectCatch:off
        Effect.try({
            try: () =>
                withoutRejectionScope(() => {
                    const result = hook(key, signal)
                    throwIfErr(result)
                    return result
                }),
            // Keep the thrown value itself for the failure report
            catch: (error) => error,
        }).pipe(
            Effect.flatMap((result) =>
                typeof (result as PromiseLike<unknown> | null | undefined)?.then === "function"
                    ? // @effect-diagnostics-next-line unknownInEffectCatch:off
                      Effect.tryPromise({
                          try: () =>
                              withoutRejectionScope(() =>
                                  Promise.resolve(result as PromiseLike<unknown>).then(throwIfErr),
                              ),
                          catch: (error) => error,
                      })
                    : Effect.void,
            ),
        )
}
