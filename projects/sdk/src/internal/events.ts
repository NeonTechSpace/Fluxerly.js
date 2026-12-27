/**
 * Event intake: Per-subscription scheduling, bounded pending delivery, overflow policies and event waits, split into
 * [options](/projects/sdk/src/internal/events/options.ts), [middleware](/projects/sdk/src/internal/events/middleware.ts),
 * [source](/projects/sdk/src/internal/events/source.ts), [managed](/projects/sdk/src/internal/events/managed.ts) and
 * [waiter](/projects/sdk/src/internal/events/waiter.ts).
 * Invariant: Gateway callbacks never await consumer work, overflow ends only the affected subscription, and shutdown discards
 * pending delivery with one record per subscription that had waiting events. Default callback promises stay application-owned
 * while native cleanup is cooperative and awaited, and a native handler's shutdown request runs in the client scope so the
 * handler never joins itself. A draining shutdown seals the bus: New events and registrations are refused while running and
 * queued handler work continues until the client stops the bus, which records how many refused events had a subscription.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { ClientClosedError, ConfigurationError } from "#sdk/errors"
import type {
    EventBufferOptions,
    EventContext,
    EventEntry,
    EventMap,
    EventName,
    EventSubscribeOptions,
    EventWithContext,
    HandlerOptions,
    PreviousSnapshot,
} from "#sdk/events"
import type { EventOverflowError, EventReadError, RegistrationError } from "#sdk/message-errors"
import type { Message, MessageCore, MessageReference } from "#sdk/messages"
import type { MessageReaction, MessageReactionBatch } from "#sdk/reactions"
import { inputDefect } from "./defects.js"
import type { FailureReporter, HookQueue, InternalReport } from "./failures.js"
import type { ClientLogger } from "./logging.js"
import { CallbackRuns } from "./rejection-scope.js"
import { runManagedSubscription, type ManagedBusHost } from "./events/managed.js"
import type { InternalMiddleware } from "./events/middleware.js"
import {
    eventWithContext,
    handlerOptionKeys,
    isMessageEvent,
    limits,
    partitionReadyError,
    subscriptionOptionKeys,
    unknownEventError,
    type Delivery,
    type Limits,
    type Origin,
    type PartitionReady,
} from "./events/options.js"
import { emptyEventSources, EventSource, type EventSourceMap } from "./events/source.js"

export {
    defaultMiddleware,
    identifyCommand,
    nativeMiddleware,
    recordCommandFailure,
    type InternalMiddleware,
} from "./events/middleware.js"
export { defaultPartitionReady, isMessageEvent, type PartitionReady } from "./events/options.js"
export { EventSource } from "./events/source.js"
export { waitForEvent } from "./events/waiter.js"

/** One context-bearing subscription handle backed by an EventSource */
export interface EventDeliverySource<out A> {
    readonly id: string
    readonly source: Pick<EventSource, "stop" | "closed" | "id">
    readonly closed: EventSource["closed"]
    stop(): void
    next(): Effect.Effect<A | null, EventReadError>
}

function streamFromSource<T>(source: EventSource<T>): Stream.Stream<T, EventOverflowError> {
    return Stream.fromEffectRepeat(source.take()).pipe(Stream.takeWhile((message): message is T => message !== null))
}

function streamFromOpen<T>(
    open: Effect.Effect<EventSource<T>, RegistrationError>,
): Stream.Stream<T, RegistrationError | EventOverflowError> {
    return Stream.unwrap(
        Effect.gen(function* () {
            const source = yield* Effect.acquireRelease(open, (source) => Effect.sync(() => source.stop()))
            return streamFromSource(source)
        }),
    )
}

function streamDeliveriesFromSource<T, R>(
    source: EventSource<T>,
    project: (delivery: Delivery<T>) => R,
): Stream.Stream<R, EventOverflowError> {
    return Stream.fromEffectRepeat(source.takeDelivery()).pipe(
        Stream.takeWhile((delivery): delivery is Delivery<T> => delivery !== null),
        Stream.map(project),
    )
}

function streamDeliveriesFromOpen<T, R>(
    open: Effect.Effect<EventSource<T>, RegistrationError>,
    project: (delivery: Delivery<T>) => R,
): Stream.Stream<R, RegistrationError | EventOverflowError> {
    return Stream.unwrap(
        Effect.gen(function* () {
            const source = yield* Effect.acquireRelease(open, (source) => Effect.sync(() => source.stop()))
            return streamDeliveriesFromSource(source, project)
        }),
    )
}

export class EventBus<M extends MessageCore = Message> {
    constructor(
        private readonly logging?: () => ClientLogger,
        private readonly failures?: () => FailureReporter,
    ) {}
    #nextId = 0

    #reactionCollectors = new Map<
        string,
        Set<
            (reaction: MessageReaction | MessageReactionBatch, bytes: number, shardId: number, removal: boolean) => void
        >
    >()
    /** Open reaction listeners that also receive single removals, so Identify keeps MESSAGE_REACTION_REMOVE */
    #reactionRemovalListeners = 0

    /**
     * Exact message selection precedes queue admission, and user filters run outside gateway decoding.
     * With removals, single messageReactionRemove events reach the listener in the same order as additions
     */
    listenReactions(
        target: MessageReference,
        listener: (reaction: MessageReaction | MessageReactionBatch, bytes: number, event: EventName) => void,
        shardId?: number,
        removals = false,
    ) {
        const key = `${target.channelId}:${target.id}`
        let listeners = this.#reactionCollectors.get(key)
        if (!listeners) this.#reactionCollectors.set(key, (listeners = new Set()))
        const offer = (
            message: MessageReaction | MessageReactionBatch,
            bytes: number,
            sourceShard: number,
            removal: boolean,
        ) => {
            if ((removals || !removal) && (shardId === undefined || shardId === sourceShard))
                listener(
                    message,
                    bytes,
                    removal
                        ? "messageReactionRemove"
                        : "reactions" in message
                          ? "messageReactionAddMany"
                          : "messageReactionAdd",
                )
        }
        listeners.add(offer)
        if (removals) this.#reactionRemovalListeners += 1
        let open = true
        return () => {
            if (!open) return
            open = false
            if (removals) this.#reactionRemovalListeners -= 1
            listeners.delete(offer)
            if (!listeners.size) this.#reactionCollectors.delete(key)
        }
    }
    #collectors = new Map<string, Set<(message: M, bytes: number, shardId: number) => void>>()

    /** Channel selection precedes collector queue admission. These callbacks only enqueue, never run user filters */
    listenMessages(channelId: string, listener: (message: M, bytes: number) => void, shardId?: number) {
        let listeners = this.#collectors.get(channelId)
        if (!listeners) this.#collectors.set(channelId, (listeners = new Set()))
        const offer = (message: M, bytes: number, sourceShard: number) => {
            if (shardId === undefined || shardId === sourceShard) listener(message, bytes)
        }
        listeners.add(offer)
        return () => {
            listeners.delete(offer)
            if (!listeners.size) this.#collectors.delete(channelId)
        }
    }
    #sources: EventSourceMap<M> = emptyEventSources<M>()
    /** Every open source across all events, without duplicates for multi-event subscriptions */
    #activeSources = new Set<EventSource<unknown>>()
    /** Registered middleware in registration order. Replaced rather than mutated, so an invocation keeps the list it started with */
    #middleware: readonly InternalMiddleware[] = []
    /** Whether the bus stopped with its client, so registration fails with ClientClosedError */
    get closed() {
        return this.#closed
    }
    /** Gateway intake, event registration and health checks must agree on when a drain starts */
    get accepting() {
        return !this.#sealed && !this.#closed
    }
    /** The error for new work once the bus stops accepting events. Handlers it ends are not reported as failed */
    refusal(): ClientClosedError {
        return this.failures?.().refusal() ?? new ClientClosedError()
    }
    /** Add middleware around later on handler invocations, returning its idempotent removal */
    addMiddleware(middleware: InternalMiddleware): () => void {
        // A wrapper gives each registration its own identity, even for a middleware function registered twice
        const entry: InternalMiddleware = (invocation, next) => middleware(invocation, next)
        this.#middleware = [...this.#middleware, entry]
        return () => {
            this.#middleware = this.#middleware.filter((candidate) => candidate !== entry)
        }
    }
    /** Whether any open source currently receives this event, so producers can skip building unused payloads */
    hasSources(event: EventName): boolean {
        return this.#sources[event].size > 0
    }
    /** Whether the application itself receives this event, without the sources that SDK workflows open for themselves */
    hasApplicationSources(event: EventName): boolean {
        for (const source of this.#sources[event]) if (source.meta.internal !== true) return true
        return false
    }
    /** Whether any open message collector currently listens on any channel */
    hasMessageCollectors(): boolean {
        return this.#collectors.size > 0
    }
    /** Whether any open reaction collector listens for reaction events, or specifically single reaction removals */
    hasReactionCollectors(removalOnly = false): boolean {
        return removalOnly ? this.#reactionRemovalListeners > 0 : this.#reactionCollectors.size > 0
    }
    /** Event names with at least one open subscription, stream, wait or collector */
    registeredEvents(): ReadonlySet<EventName> {
        const names = new Set(
            (Object.keys(this.#sources) as EventName[]).filter((event) => this.#sources[event].size > 0),
        )
        if (this.#collectors.size) names.add("messageCreate")
        if (this.#reactionCollectors.size) {
            names.add("messageReactionAdd")
            names.add("messageReactionAddMany")
        }
        if (this.#reactionRemovalListeners) names.add("messageReactionRemove")
        return names
    }
    #closed = false
    /** Whether intake stopped for a draining shutdown: New events and registrations are refused, admitted work continues */
    #sealed = false
    /** Events accepted so far, across all shards of the client: The last receipt given */
    #receipts = 0
    /** Events refused after sealing that an open subscription or collector would have received, by name, reported once when the bus stops */
    #refused = new Map<EventName, number>()
    /** Handler invocations started and not yet finished, counted from admission so a drain never misses one about to start */
    #running = 0
    /** Released and replaced whenever a handler invocation finishes, so a drain can wait for progress */
    #progress = Deferred.makeUnsafe<void>()
    #closingSources: Pick<EventSource, "stop" | "closed">[] = []
    #handlerFibers = new Set<number>()
    /** Handler invocations in progress as callback runs, so a manual test clock can see which await an SDK call */
    readonly callbackRuns = new CallbackRuns()
    ownsHandler(fiberId: number) {
        return this.#handlerFibers.has(fiberId)
    }
    /** Stop intake for a draining shutdown. Handlers keep running, and events already waiting in on handler queues still run */
    seal() {
        this.#sealed = true
    }
    /** Handler invocations still running and events still waiting in on handler queues */
    drainState(): { readonly running: number; readonly waiting: number } {
        let waiting = 0
        for (const source of this.#activeSources)
            if (source.meta.managed && source.active) waiting += source.pendingCount
        return { running: this.#running, waiting }
    }
    /** Wait until the next handler invocation finishes */
    progress(): Effect.Effect<void> {
        return Effect.suspend(() => Deferred.await(this.#progress))
    }
    #invocationFinished() {
        this.#running--
        this.#signalProgress()
    }
    /** Wake a waiting drain after its work changed without a finished invocation, such as a closed subscription */
    #signalProgress() {
        const released = this.#progress
        this.#progress = Deferred.makeUnsafe<void>()
        Deferred.doneUnsafe(released, Effect.void)
    }
    diagnostics() {
        let queuedEvents = 0
        let queuedBytes = 0
        for (const source of this.#activeSources) {
            queuedEvents += source.pendingCount
            queuedBytes += source.pendingBytes
        }
        return {
            accepting: this.accepting,
            subscriptions: this.#activeSources.size,
            messageCollectors: [...this.#collectors.values()].reduce((total, listeners) => total + listeners.size, 0),
            reactionCollectors: [...this.#reactionCollectors.values()].reduce(
                (total, listeners) => total + listeners.size,
                0,
            ),
            activeHandlers: this.#handlerFibers.size,
            queuedEvents,
            queuedBytes,
        }
    }
    /**
     * Open a source for one event. Misuse fails with ConfigurationError before the closed check. On a closing or closed
     * bus, whenClosed "closed" returns an already-stopped source that never receives events, because shutdown can race a
     * still-running handler that registers, and whenClosed "fail" fails with ClientClosedError for one-shot waits.
     * An omitted overflow policy uses defaultOverflow, stop unless the caller names another
     */
    open<K extends EventName>(
        event: K,
        options?: EventSubscribeOptions | HandlerOptions,
        behavior: {
            readonly managed?: boolean
            readonly whenClosed?: "closed" | "fail"
            /** An SDK workflow reads the event for itself, so hasApplicationSources leaves the source out */
            readonly internal?: boolean
            readonly defaultOverflow?: Limits["overflow"]
            /** A partitionReady hook to check against the partition, before the closed check like other misuse */
            readonly partitionReady?: unknown
            /** Accept handler options rather than only the queue limits of a subscription */
            readonly handler?: boolean
        } = {},
    ): Effect.Effect<EventSource<EventMap<M>[K]>, RegistrationError> {
        const { managed = false, whenClosed = "closed", defaultOverflow = "stop" } = behavior
        return Effect.suspend((): Effect.Effect<EventSource<EventMap<M>[K]>, RegistrationError> => {
            if (typeof event !== "string" || !Object.hasOwn(this.#sources, event))
                return Effect.fail(unknownEventError(event, Object.keys(this.#sources)))
            let settings: Limits | ConfigurationError
            try {
                settings = limits(
                    event,
                    options,
                    defaultOverflow,
                    behavior.handler === true ? handlerOptionKeys : subscriptionOptionKeys,
                )
            } catch (error) {
                return Effect.failCause(inputDefect(error))
            }
            if (settings instanceof ConfigurationError) return Effect.fail(settings)
            const misuse = partitionReadyError(behavior.partitionReady, settings.partition)
            if (misuse) return Effect.fail(misuse)
            // A draining client receives no new events, so a new registration is as closed as after shutdown
            if (!this.accepting)
                return whenClosed === "fail"
                    ? Effect.fail(this.refusal())
                    : Effect.succeed(this.#closedSource(event, settings, managed))
            const sources = this.#sources[event]
            const source = new EventSource<EventMap<M>[K]>(
                settings,
                () => {
                    sources.delete(source)
                    this.#activeSources.delete(source as EventSource<unknown>)
                    this.#signalProgress()
                },
                {
                    event,
                    id: `${event}#${++this.#nextId}`,
                    logger: this.logging,
                    managed,
                    internal: behavior.internal === true,
                },
            )
            sources.add(source)
            this.#activeSources.add(source as EventSource<unknown>)
            return Effect.succeed(source)
        })
    }
    /**
     * Open one shared source listening to multiple distinct events in arrival order.
     * Misuse fails with ConfigurationError before the closed check. Closing removes the source from every listed event atomically
     */
    openMany<K extends EventName>(
        events: readonly K[],
        options?: HandlerOptions<EventEntry<K, M>>,
        behavior: {
            readonly managed?: boolean
            readonly defaultOverflow?: Limits["overflow"]
            readonly partitionReady?: unknown
        } = {},
    ): Effect.Effect<EventSource<EventMap<M>[K]>, RegistrationError> {
        const { managed = false, defaultOverflow = "stop" } = behavior
        return Effect.suspend((): Effect.Effect<EventSource<EventMap<M>[K]>, RegistrationError> => {
            if (!Array.isArray(events) || events.length === 0)
                return Effect.fail(
                    new ConfigurationError("event", "The onMany event list must be a non-empty array of event names", {
                        hint: 'Pass one or more event names, such as ["messageReactionAdd", "messageReactionRemove"]',
                    }),
                )
            const listed: K[] = []
            const seen = new Set<string>()
            for (let index = 0; index < events.length; index += 1) {
                if (!Object.hasOwn(events, index))
                    return Effect.fail(
                        new ConfigurationError("event", "The onMany event list must not have empty slots"),
                    )
                const name: unknown = events[index]
                if (typeof name !== "string" || !Object.hasOwn(this.#sources, name))
                    return Effect.fail(unknownEventError(name, Object.keys(this.#sources)))
                if (seen.has(name))
                    return Effect.fail(
                        new ConfigurationError("event", `Duplicate event name ${JSON.stringify(name)} in onMany`, {
                            hint: "List each event name at most once",
                        }),
                    )
                seen.add(name)
                listed.push(name as K)
            }
            const frozenEvents = Object.freeze(listed)
            let settings: Limits | ConfigurationError
            try {
                settings = limits(frozenEvents, options, defaultOverflow, handlerOptionKeys)
            } catch (error) {
                return Effect.failCause(inputDefect(error))
            }
            if (settings instanceof ConfigurationError) return Effect.fail(settings)
            const misuse = partitionReadyError(behavior.partitionReady, settings.partition)
            if (misuse) return Effect.fail(misuse)
            if (!this.accepting)
                return Effect.succeed(this.#closedSource(frozenEvents[0]!, settings, managed, frozenEvents))
            const source = new EventSource<EventMap<M>[K]>(
                settings,
                () => {
                    for (const name of frozenEvents) this.#bucket(name).delete(untypedSource)
                    this.#activeSources.delete(untypedSource)
                    this.#signalProgress()
                },
                {
                    event: frozenEvents[0]!,
                    events: frozenEvents,
                    id: `onMany#${++this.#nextId}`,
                    logger: this.logging,
                    managed,
                },
            )
            const untypedSource = source as unknown as EventSource<unknown>
            for (const name of frozenEvents) this.#bucket(name).add(untypedSource)
            this.#activeSources.add(untypedSource)
            return Effect.succeed(source)
        })
    }
    #bucket(event: EventName): Set<EventSource<unknown>> {
        return (this.#sources as unknown as Record<EventName, Set<EventSource<unknown>>>)[event]
    }
    /** A source registered after shutdown began: Stopped at once, never added to the bus and recorded as a warning */
    #closedSource<K extends EventName>(
        event: K,
        settings: Limits,
        managed: boolean,
        events?: readonly EventName[],
    ): EventSource<EventMap<M>[K]> {
        const id = `${events ? "onMany" : event}#${++this.#nextId}`
        const source = new EventSource<EventMap<M>[K]>(settings, () => undefined, {
            event,
            ...(events === undefined ? {} : { events }),
            id,
            logger: this.logging,
            managed,
        })
        source.stop()
        this.logging?.().log({
            level: "warn",
            category: "events",
            code: "events.registeredAfterShutdown",
            message: `The ${events ? events.join(", ") : event} subscription ${id} was registered after the client began shutting down, so it starts closed and receives no events`,
            event,
            subscriptionId: id,
            ...(events === undefined ? {} : { fields: { events: events.join(", ") } }),
        })
        return source
    }
    /** The receipt of the most recently accepted event, 0 before any */
    get lastReceipt() {
        return this.#receipts
    }
    offer<K extends EventName>(
        event: K,
        message: EventMap<M>[K],
        bytes: number,
        shardId = 0,
        sessionEpoch = 0,
        previous?: PreviousSnapshot<K, M>,
    ) {
        if (this.#closed) return
        const reaction =
            event === "messageReactionAdd" ||
            event === "messageReactionAddMany" ||
            (event === "messageReactionRemove" && this.#reactionRemovalListeners)
                ? (message as MessageReaction | MessageReactionBatch)
                : undefined
        const reactionCollectors = reaction && this.#reactionCollectors.get(`${reaction.channelId}:${reaction.id}`)
        const createdMessage = event === "messageCreate" && isMessageEvent<K, M>(event, message) ? message : undefined
        const messageCollectors = createdMessage ? this.#collectors.get(createdMessage.channelId) : undefined
        if (this.#sealed) {
            // Collectors count too, so an event only a collector would have received is still recorded
            if (this.#sources[event].size || reactionCollectors || messageCollectors)
                this.#refused.set(event, (this.#refused.get(event) ?? 0) + 1)
            return
        }
        // One number for the event, so every handler of it sees the same one, and events decoded from one frame follow
        // one another in dispatch order
        const receipt = ++this.#receipts
        for (const offer of reactionCollectors ?? [])
            offer(reaction!, bytes, shardId, event === "messageReactionRemove")
        if (createdMessage) for (const offer of messageCollectors ?? []) offer(createdMessage, bytes, shardId)
        const origin: Origin =
            previous === undefined ? { shardId, sessionEpoch, receipt } : { shardId, sessionEpoch, receipt, previous }
        for (const source of this.#sources[event]) source.offer(message, bytes, origin, event)
    }
    stop() {
        if (this.#closed) return
        this.#closed = true
        if (this.#refused.size) {
            const logger = this.logging?.()
            let refused = 0
            for (const [event, count] of this.#refused) {
                logger?.countDrop("closed", count, event)
                refused += count
            }
            logger?.log({
                level: "info",
                category: "events",
                code: "events.refused",
                message: `The draining shutdown refused ${refused} received ${refused === 1 ? "event" : "events"} that open subscriptions or collectors would have received, because it accepts no new events`,
                fields: { refused },
            })
        }
        this.#closingSources = [...this.#activeSources]
        for (const source of this.#closingSources) source.stop(undefined, "clientClosed")
    }
    shutdown(): Effect.Effect<void> {
        return Effect.suspend(() => {
            this.stop()
            return Effect.forEach(this.#closingSources, (source) => Effect.exit(Deferred.await(source.closed)), {
                concurrency: "unbounded",
            }).pipe(
                Effect.flatMap((exits) => {
                    const reasons = exits.flatMap((exit) =>
                        Exit.isFailure(exit) && Cause.hasDies(exit.cause)
                            ? exit.cause.reasons.filter((reason) => reason._tag !== "Fail")
                            : [],
                    )
                    return reasons.length ? Effect.failCause(Cause.fromReasons<never>(reasons)) : Effect.void
                }),
                Effect.ensuring(
                    Effect.sync(() => {
                        this.#closingSources = []
                    }),
                ),
            )
        })
    }
    /** Open a context-bearing pull subscription whose next yields `{ payload, context }` pairs */
    openDelivery<K extends EventName>(
        event: K,
        options?: EventSubscribeOptions,
    ): Effect.Effect<EventDeliverySource<EventWithContext<K, M>>, RegistrationError> {
        return Effect.map(this.open(event, options), (source) =>
            Object.freeze({
                id: source.id,
                source,
                closed: source.closed,
                stop: () => source.stop(),
                next: () =>
                    Effect.map(source.nextDelivery(), (delivery) =>
                        delivery === null ? null : eventWithContext<K, M>(delivery),
                    ),
            }),
        )
    }
    stream<K extends EventName>(
        event: K,
        options?: EventBufferOptions,
    ): Stream.Stream<EventMap<M>[K], RegistrationError | EventOverflowError> {
        return streamFromOpen<EventMap<M>[K]>(this.open(event, options))
    }
    /** Open a context-bearing Event Stream yielding `{ payload, context }` pairs */
    streamDelivery<K extends EventName>(
        event: K,
        options?: EventSubscribeOptions,
    ): Stream.Stream<EventWithContext<K, M>, RegistrationError | EventOverflowError> {
        return streamDeliveriesFromOpen<EventMap<M>[K], EventWithContext<K, M>>(this.open(event, options), (delivery) =>
            eventWithContext<K, M>(delivery),
        )
    }

    /**
     * Register a handler for one event in the given scope, with its delivery options, an optional failure hook, an
     * optional command name for reports and observations, and an optional partitionReady hook
     */
    on<K extends EventName, E = never, R = never, E2 = never, R2 = never, E3 = E2, R3 = R2>(
        event: K,
        subscription: {
            readonly handler: (message: EventMap<M>[K], context: EventContext<K, M>) => Effect.Effect<unknown, E, R>
            readonly options?: HandlerOptions<EventMap<M>[K]> | undefined
            readonly onError?: ((report: InternalReport) => Effect.Effect<unknown, E2, R2>) | undefined
            readonly scope: Scope.Scope
            readonly command?: string | undefined
            readonly partitionReady?: PartitionReady<E3, R3> | undefined
            /** An existing queue that delivers this subscription's reports instead of one built from onError */
            readonly reports?: HookQueue | undefined
        },
    ): Effect.Effect<EventSource<EventMap<M>[K]>, RegistrationError, R | R2 | R3> {
        const { handler, options, onError, scope, command, partitionReady, reports } = subscription
        const bus = this
        return Effect.uninterruptible(
            Effect.gen(function* () {
                if (typeof handler !== "function")
                    return yield* Effect.fail(new ConfigurationError("handler", "The event handler must be a function"))
                if (onError !== undefined && typeof onError !== "function")
                    return yield* Effect.fail(
                        new ConfigurationError("onError", 'The option "onError" must be a function'),
                    )
                // Handlers drop the oldest waiting event by default, so one burst never ends a long-lived handler
                const source = yield* bus.open<K>(event, options, {
                    managed: true,
                    defaultOverflow: "dropOldest",
                    partitionReady,
                    handler: true,
                })
                return yield* runManagedSubscription<K, M, E, R, E2 | E3, R2 | R3>(bus.#managedHost(), source, {
                    deliver: (_event, message, context) => handler(message, context),
                    onError,
                    scope,
                    command,
                    partitionReady,
                    reports,
                })
            }),
        )
    }

    /**
     * Register one handler for several distinct events sharing a single bounded queue and partition order
     */
    onMany<K extends EventName, E = never, R = never, E2 = never, R2 = never, E3 = E2, R3 = R2>(
        events: readonly K[],
        subscription: {
            readonly handler: (entry: EventEntry<K, M>, context: EventContext<K, M>) => Effect.Effect<unknown, E, R>
            readonly options?: HandlerOptions<EventEntry<K, M>> | undefined
            readonly onError?: ((report: InternalReport) => Effect.Effect<unknown, E2, R2>) | undefined
            readonly scope: Scope.Scope
            readonly partitionReady?: PartitionReady<E3, R3> | undefined
            readonly reports?: HookQueue | undefined
        },
    ): Effect.Effect<EventSource<EventMap<M>[K]>, RegistrationError, R | R2 | R3> {
        const { handler, options, onError, scope, partitionReady, reports } = subscription
        const bus = this
        return Effect.uninterruptible(
            Effect.gen(function* () {
                if (typeof handler !== "function")
                    return yield* Effect.fail(new ConfigurationError("handler", "The event handler must be a function"))
                if (onError !== undefined && typeof onError !== "function")
                    return yield* Effect.fail(
                        new ConfigurationError("onError", 'The option "onError" must be a function'),
                    )
                const source = yield* bus.openMany<K>(events, options, {
                    managed: true,
                    defaultOverflow: "dropOldest",
                    partitionReady,
                })
                return yield* runManagedSubscription<K, M, E, R, E2 | E3, R2 | R3>(bus.#managedHost(), source, {
                    deliver: (deliveryEvent, message, context) =>
                        handler(
                            Object.freeze({ event: deliveryEvent, payload: message }) as unknown as EventEntry<K, M>,
                            context,
                        ),
                    onError,
                    scope,
                    partitionReady,
                    reports,
                })
            }),
        )
    }

    #managedHost(): ManagedBusHost {
        return {
            logging: this.logging,
            failures: this.failures,
            callbackRuns: this.callbackRuns,
            middleware: () => this.#middleware,
            addHandlerFiber: (fiberId) => void this.#handlerFibers.add(fiberId),
            deleteHandlerFiber: (fiberId) => void this.#handlerFibers.delete(fiberId),
            invocationStarted: () => {
                this.#running++
            },
            invocationFinished: () => this.#invocationFinished(),
            signalProgress: () => this.#signalProgress(),
        }
    }
}
