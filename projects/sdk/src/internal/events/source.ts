/**
 * Bounded event subscription queue with overflow policies, fair per-partition eviction and drop accounting.
 * Invariant: Gateway callbacks never await consumer work, overflow ends only the affected subscription, and with
 * dropOldest on a partitioned source a full queue discards from the longest backlog rather than the oldest event overall,
 * so one key's backlog cannot take room from a shorter one.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { ConfigurationError } from "#sdk/errors"
import type { EventMap, EventName } from "#sdk/events"
import { EventOverflowError, EventReadBusyError, type EventReadError } from "#sdk/message-errors"
import type { Message, MessageCore } from "#sdk/messages"
import {
    countEvents,
    groupOf,
    partitionKey,
    type Delivery,
    type Group,
    type Limits,
    type Origin,
    type SourceMeta,
} from "./options.js"

type Resume<A> = (value: Effect.Effect<Delivery<A> | null, EventOverflowError>) => void

/** One bounded subscription. Gateway callbacks never await asynchronous consumer work, though a waiting synchronous filter can continue immediately after admission */
export class EventSource<A = Message> {
    readonly closed = Deferred.makeUnsafe<void, EventOverflowError>()
    readonly limits: Limits
    #pending: Delivery<A>[] = []
    #bytes = 0
    /** Waiting events per partition key, or for the failed-key bucket, kept only for a partitioned source */
    #waiting = new Map<Group, number>()
    #waiters = new Set<Resume<A>>()
    #active = true
    #reading = false
    #failure: EventOverflowError | undefined
    #overflowEvent: EventName | undefined
    #stopWorker: (() => void) | undefined
    #managed = false
    #cleanupCause: Cause.Cause<never> = Cause.empty
    #arrival: ((key: string | undefined) => void) | undefined
    readonly meta: SourceMeta

    constructor(
        limits: Limits,
        readonly release: () => void,
        meta: SourceMeta = { event: "messageCreate", id: "messageCreate#0", logger: undefined, managed: false },
    ) {
        this.limits = limits
        this.meta = meta
    }
    /** Stable subscription identifier used in failure reports and log records */
    get id() {
        return this.meta.id
    }
    get active() {
        return this.#active
    }
    get failure() {
        return this.#failure
    }
    /** Event name that triggered an overflow stop on this source, when any */
    get overflowEvent() {
        return this.#overflowEvent
    }
    /** Events waiting in this source's queue */
    get pendingCount() {
        return this.#pending.length
    }
    /** UTF-8 bytes of received frames waiting in this source's queue */
    get pendingBytes() {
        return this.#bytes
    }

    /** Events of this key waiting in the queue, not counting one that started */
    waitingFor(key: string): number {
        return this.#waiting.get(key) ?? 0
    }

    /** Keys with at least one waiting event, for a partitioned source */
    waitingKeys(): string[] {
        return [...this.#waiting.keys()].filter((key): key is string => typeof key === "string")
    }

    /**
     * Call this function after each event that enters the queue, for a worker that selects events with takeFirst.
     * It receives the event's partition key, or undefined when computing the key failed
     */
    onArrival(callback: (key: string | undefined) => void) {
        this.#arrival = callback
    }

    /** Remove and return the first waiting event that accept selects, or undefined when none qualifies */
    takeFirst(accept: (delivery: Delivery<A>) => boolean): Delivery<A> | undefined {
        if (!this.#active) return undefined
        const index = this.#pending.findIndex(accept)
        if (index === -1) return undefined
        return this.#remove(index)
    }

    /** Remove and return every waiting event of this key in receive order */
    takeKey(key: string): Delivery<A>[] {
        if (!this.#active) return []
        const taken: Delivery<A>[] = []
        const kept: Delivery<A>[] = []
        for (const delivery of this.#pending) (delivery.key === key ? taken : kept).push(delivery)
        for (const delivery of taken) this.#forget(delivery)
        this.#pending = kept
        return taken
    }

    /** Drop one waiting event from the accounting */
    #forget(delivery: Delivery<A>) {
        this.#bytes -= delivery.bytes
        if (this.limits.partition === undefined) return
        const group = groupOf(delivery)
        const count = this.#waiting.get(group)! - 1
        if (count > 0) this.#waiting.set(group, count)
        else this.#waiting.delete(group)
    }

    #remove(index: number): Delivery<A> {
        const [delivery] = this.#pending.splice(index, 1)
        this.#forget(delivery!)
        return delivery!
    }

    /** Queue one admitted event and tell the worker */
    #push(delivery: Delivery<A>) {
        this.#pending.push(delivery)
        this.#bytes += delivery.bytes
        if (this.limits.partition !== undefined) {
            const group = groupOf(delivery)
            this.#waiting.set(group, (this.#waiting.get(group) ?? 0) + 1)
        }
        this.#arrival?.(typeof delivery.key === "string" ? delivery.key : undefined)
    }

    /** The partition key of an event. A throwing or invalid partition function becomes the event's failure */
    #keyOf(message: A, event: EventName): string | { readonly failure: unknown } {
        try {
            const partition = this.limits.partition!
            const value =
                this.meta.events !== undefined && typeof partition === "function"
                    ? partition(Object.freeze({ event, payload: message }) as never)
                    : partitionKey(partition, event, message)
            return value === undefined
                ? ""
                : typeof value === "string"
                  ? value
                  : {
                        failure: new ConfigurationError(
                            "partition",
                            "The partition function must return a string or undefined",
                        ),
                    }
        } catch (error) {
            return { failure: error }
        }
    }

    #delivery(message: A, bytes: number, origin: Origin, event: EventName): Delivery<A> {
        return this.limits.partition === undefined
            ? { message, bytes, event, ...origin }
            : { message, bytes, event, ...origin, key: this.#keyOf(message, event) }
    }

    /**
     * The waiting event to discard so that an arriving event of this group fits, or undefined when the arriving event
     * itself goes. A group's backlog counts the arriving event. Another group's oldest event goes only when its backlog is
     * longer, with ties going to the group whose oldest waiting event is oldest, and otherwise the group's own oldest.
     * The taken indices and count changes describe events an earlier step of the same plan already chose
     */
    #victim(group: Group, taken: ReadonlySet<number>, delta: ReadonlyMap<Group, number>): number | undefined {
        const count = (other: Group) => (this.#waiting.get(other) ?? 0) + (delta.get(other) ?? 0)
        const own = count(group) + 1
        let longest = -1
        let longestCount = 0
        let ownOldest = -1
        for (let index = 0; index < this.#pending.length; index++) {
            if (taken.has(index)) continue
            const other = groupOf(this.#pending[index]!)
            if (other === group) {
                if (ownOldest === -1) ownOldest = index
                continue
            }
            const backlog = count(other)
            if (backlog > longestCount) {
                longest = index
                longestCount = backlog
            }
        }
        if (longestCount > own) return longest
        return ownOldest === -1 ? undefined : ownOldest
    }

    /**
     * Plan the eviction that makes room for an arriving event without changing anything: The indices of the waiting events
     * to discard, or undefined when the arriving event itself is the one to discard, in which case no waiting event goes.
     * Without a partition the plan takes the oldest events
     */
    #plan(group: Group | undefined, bytes: number): number[] | undefined {
        const victims: number[] = []
        const taken = new Set<number>()
        const delta = new Map<Group, number>()
        let length = this.#pending.length
        let used = this.#bytes
        while (length >= this.limits.maxPendingMessages || bytes > this.limits.maxPendingBytes - used) {
            if (length === 0) break
            const index = group === undefined ? victims.length : this.#victim(group, taken, delta)
            if (index === undefined) return undefined
            victims.push(index)
            taken.add(index)
            const victim = this.#pending[index]!
            length--
            used -= victim.bytes
            if (group !== undefined) delta.set(groupOf(victim), (delta.get(groupOf(victim)) ?? 0) - 1)
        }
        return victims
    }

    /** Admit one event received in a frame of the given byte length, from the shard, session and receipt of its origin */
    offer(message: A, bytes: number, origin: Origin, event: EventName = this.meta.event) {
        if (!this.#active) return
        const waiter = this.#waiters.values().next().value
        if (waiter) {
            this.#waiters.delete(waiter)
            waiter(Effect.succeed({ message, bytes, event, ...origin }))
            return
        }
        const full = () =>
            this.#pending.length >= this.limits.maxPendingMessages || bytes > this.limits.maxPendingBytes - this.#bytes
        if (!full()) {
            this.#push(this.#delivery(message, bytes, origin, event))
            return
        }
        const limit = this.#pending.length >= this.limits.maxPendingMessages ? "messages" : "bytes"
        const policy = this.limits.overflow
        if (policy === "dropOldest" && bytes <= this.limits.maxPendingBytes) {
            const arriving = this.#delivery(message, bytes, origin, event)
            const victims = this.#plan(this.limits.partition === undefined ? undefined : groupOf(arriving), bytes)
            if (victims === undefined) {
                // Nothing the arrival could displace is worth more than it, so it alone goes
                this.#dropped([event], "the arriving event", limit)
                return
            }
            const droppedEvents = victims.map((index) => this.#pending[index]!.event)
            for (const index of victims.toSorted((left, right) => right - left)) this.#remove(index)
            this.#push(arriving)
            this.#dropped(
                droppedEvents,
                this.limits.partition === undefined
                    ? victims.length === 1
                        ? "the oldest waiting event"
                        : "the oldest waiting events"
                    : victims.length === 1
                      ? "the oldest waiting event of the longest backlog"
                      : "the oldest waiting events of the longest backlogs",
                limit,
            )
            return
        }
        if (policy !== "stop") {
            this.#dropped([event], "the newest event", limit)
            return
        }
        const discarded = this.#pending.length + 1
        this.#overflowEvent = event
        const failure = new EventOverflowError(
            limit,
            limit === "messages" ? this.limits.maxPendingMessages : this.limits.maxPendingBytes,
        )
        const logger = this.meta.logger?.()
        for (const [droppedEvent, amount] of countEvents([...this.#pending.map((item) => item.event), event]))
            logger?.countDrop("overflow", amount, droppedEvent)
        if (!this.meta.managed)
            logger?.log({
                level: "warn",
                category: "events",
                code: "events.overflow",
                message: `The ${this.meta.events ? this.meta.events.join(", ") : this.meta.event} subscription ${this.meta.id} stopped because ${limit === "messages" ? `more than ${failure.capacity} ${failure.capacity === 1 ? "event was" : "events were"} waiting (maxPendingMessages)` : `waiting events exceeded ${failure.capacity} bytes (maxPendingBytes)`}, so ${discarded} unhandled ${discarded === 1 ? "event was" : "events were"} discarded`,
                event,
                subscriptionId: this.meta.id,
                fields: { limit, capacity: failure.capacity, discarded },
                error: failure,
            })
        this.stop(failure)
    }

    #dropped(events: readonly EventName[], which: string, limit: "messages" | "bytes") {
        const logger = this.meta.logger?.()
        if (!logger || events.length === 0) return
        const entries = [...countEvents(events).entries()]
        const first = entries[0]
        if (first === undefined) return
        const [firstEvent, firstAmount] = first
        for (const [otherEvent, amount] of entries.slice(1)) logger.countDrop("overflow", amount, otherEvent)
        logger.drop(
            { event: "overflow", amount: firstAmount, eventName: firstEvent },
            {
                level: "warn",
                category: "events",
                code: "events.dropped",
                message: `The queue of the ${this.meta.events ? this.meta.events.join(", ") : this.meta.event} subscription ${this.meta.id} is full (${limit === "messages" ? "maxPendingMessages" : "maxPendingBytes"}), so ${which} ${events.length === 1 ? "was" : "were"} dropped`,
                event: firstEvent,
                subscriptionId: this.meta.id,
                fields: {
                    limit,
                    capacity: limit === "messages" ? this.limits.maxPendingMessages : this.limits.maxPendingBytes,
                    policy: this.limits.overflow,
                },
            },
        )
    }

    /** Stop intake and discard waiting events. The reason names who stopped it in the record of what was discarded */
    stop(failure?: EventOverflowError, reason: "clientClosed" | "subscriptionClosed" = "subscriptionClosed") {
        if (!this.#active) return
        this.#active = false
        this.#failure = failure
        // An overflow stop has already recorded and counted the events it discarded
        if (!failure && this.#pending.length) this.#discarded(reason)
        this.#pending = []
        this.#waiting.clear()
        this.#bytes = 0
        for (const resume of this.#waiters) resume(failure ? Effect.fail(failure) : Effect.succeed(null))
        this.#waiters.clear()
        this.#stopWorker?.()
        if (!this.#managed) this.finish(Exit.void)
    }

    /** Count the waiting events a stop discards and log one summary: Info when the client closes, Debug when the subscription closes */
    #discarded(reason: "clientClosed" | "subscriptionClosed", discarded: readonly Delivery<A>[] = this.#pending) {
        const count = discarded.length
        const logger = this.meta.logger?.()
        for (const [droppedEvent, amount] of countEvents(discarded.map((item) => item.event)))
            logger?.countDrop("closed", amount, droppedEvent)
        logger?.log({
            level: reason === "clientClosed" ? "info" : "debug",
            category: "events",
            code: "events.discarded",
            message: `The ${this.meta.events ? this.meta.events.join(", ") : this.meta.event} subscription ${this.meta.id} discarded ${count} waiting ${count === 1 ? "event" : "events"}, because ${reason === "clientClosed" ? "the client is closing" : "the subscription closed"}`,
            event: this.meta.event,
            subscriptionId: this.meta.id,
            fields: { discarded: count, reason },
        })
    }

    /** Count and log held events discarded directly during shutdown, such as by an interrupted partitionReady hook */
    recordDiscarded(events: readonly Delivery<A>[], reason: "clientClosed" | "subscriptionClosed") {
        if (events.length) this.#discarded(reason, events)
    }

    manage(stopWorker: () => void) {
        this.#managed = true
        this.#stopWorker = stopWorker
        if (!this.#active) stopWorker()
    }

    recordCleanup(exit: Exit.Exit<unknown, unknown>, force = false) {
        if ((force || !this.#active) && Exit.isFailure(exit) && Cause.hasDies(exit.cause)) {
            this.#cleanupCause = Cause.combine(
                this.#cleanupCause,
                Cause.fromReasons<never>(exit.cause.reasons.filter((reason) => reason._tag !== "Fail")),
            )
        }
    }

    finish(exit: Exit.Exit<unknown, unknown>) {
        this.#active = false
        this.#pending = []
        this.#waiting.clear()
        this.#bytes = 0
        this.#stopWorker = undefined
        this.#arrival = undefined
        this.release()
        let cause: Cause.Cause<EventOverflowError> = this.#failure ? Cause.fail(this.#failure) : Cause.empty
        if (Exit.isFailure(exit) && Cause.hasDies(exit.cause)) {
            cause = Cause.combine(
                cause,
                Cause.fromReasons(exit.cause.reasons.filter((reason) => reason._tag !== "Fail")),
            )
        }
        cause = Cause.fromReasons([...new Set([...cause.reasons, ...this.#cleanupCause.reasons])])
        Deferred.doneUnsafe(this.closed, cause.reasons.length ? Effect.failCause(cause) : Effect.void)
    }

    take(): Effect.Effect<A | null, EventOverflowError> {
        return Effect.map(this.takeDelivery(), (delivery) => (delivery === null ? null : delivery.message))
    }

    /** Take the next event with the shard, session epoch and frame size it arrived with */
    takeDelivery(): Effect.Effect<Delivery<A> | null, EventOverflowError> {
        return Effect.suspend(() => {
            if (this.#failure) return Effect.fail(this.#failure)
            if (!this.#active) return Effect.succeed(null)
            if (this.#pending.length) return Effect.succeed(this.#remove(0))
            return Effect.callback<Delivery<A> | null, EventOverflowError>((resume) => {
                this.#waiters.add(resume)
                return Effect.sync(() => {
                    this.#waiters.delete(resume)
                })
            })
        })
    }

    /** Read the next delivery with its shard, session epoch, receipt, byte size and previous snapshot, enforcing one pending read at a time */
    nextDelivery(): Effect.Effect<Delivery<A> | null, EventReadError> {
        return Effect.uninterruptibleMask((restore): Effect.Effect<Delivery<A> | null, EventReadError> => {
            if (this.#reading) return Effect.fail(new EventReadBusyError())
            this.#reading = true
            return restore(this.takeDelivery()).pipe(
                Effect.ensuring(
                    Effect.sync(() => {
                        this.#reading = false
                    }),
                ),
            )
        })
    }

    next(): Effect.Effect<A | null, EventReadError> {
        return Effect.map(this.nextDelivery(), (delivery) => (delivery === null ? null : delivery.message))
    }
}

export type EventSourceMap<M extends MessageCore> = { [K in EventName]: Set<EventSource<EventMap<M>[K]>> }

/** Fresh empty per-event subscription sets covering every supported EventName */
export function emptyEventSources<M extends MessageCore>(): EventSourceMap<M> {
    return {
        userUpdate: new Set(),
        directMessageCreate: new Set(),
        directMessageUpdate: new Set(),
        directMessageDelete: new Set(),
        directMessageRecipientAdd: new Set(),
        directMessageRecipientRemove: new Set(),
        guildCreate: new Set(),
        guildUpdate: new Set(),
        guildDelete: new Set(),
        webhooksUpdate: new Set(),
        inviteCreate: new Set(),
        inviteDelete: new Set(),
        guildAuditLogEntryCreate: new Set(),
        guildEmojisUpdate: new Set(),
        guildStickersUpdate: new Set(),
        guildSoundboardSoundCreate: new Set(),
        guildSoundboardSoundUpdate: new Set(),
        guildSoundboardSoundDelete: new Set(),
        guildSoundboardSoundsUpdate: new Set(),
        voiceChannelEffectSend: new Set(),
        guildChannelCreate: new Set(),
        guildChannelUpdate: new Set(),
        guildChannelDelete: new Set(),
        guildChannelUpdateBulk: new Set(),
        threadCreate: new Set(),
        threadUpdate: new Set(),
        threadDelete: new Set(),
        threadListSync: new Set(),
        threadMembersUpdate: new Set(),
        threadMemberUpdate: new Set(),
        channelPinsUpdate: new Set(),
        guildMemberAdd: new Set(),
        guildMemberUpdate: new Set(),
        guildMemberRemove: new Set(),
        presenceUpdate: new Set(),
        voiceStateSnapshot: new Set(),
        voiceStateUpdate: new Set(),
        voiceServerUpdate: new Set(),
        voiceSignal: new Set(),
        guildBanAdd: new Set(),
        guildBanRemove: new Set(),
        guildRoleDelete: new Set(),
        guildRoleCreate: new Set(),
        guildRoleUpdate: new Set(),
        guildRoleUpdateBulk: new Set(),
        typingStart: new Set(),
        messageCreate: new Set(),
        messageUpdate: new Set(),
        messageDelete: new Set(),
        messageDeleteBulk: new Set(),
        messageReactionAdd: new Set(),
        messagePollVoteAdd: new Set(),
        messagePollVoteAddMany: new Set(),
        messagePollVoteRemove: new Set(),
        messagePollVoteRemoveMany: new Set(),
        messageReactionAddMany: new Set(),
        messageReactionRemove: new Set(),
        messageReactionRemoveAll: new Set(),
        messageReactionRemoveEmoji: new Set(),
        guildHealthUpdate: new Set(),
        entranceSoundPlay: new Set(),
        callCreate: new Set(),
        callUpdate: new Set(),
        callDelete: new Set(),
        forumUnreads: new Set(),
        stageInstanceCreate: new Set(),
        stageInstanceUpdate: new Set(),
        stageInstanceDelete: new Set(),
        stageCountsUpdate: new Set(),
        stageVoiceStatesSync: new Set(),
        voiceJoinQueued: new Set(),
        guildMemberListUpdate: new Set(),
        threadMemberListUpdate: new Set(),
        stageAudienceListUpdate: new Set(),
        guildSync: new Set(),
        shardReady: new Set(),
        rateLimited: new Set(),
        raw: new Set(),
        gatewayError: new Set(),
    }
}
