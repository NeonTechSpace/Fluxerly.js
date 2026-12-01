/**
 * Single-consumption filtered event waits with deadline enforcement and scoped source release.
 * Invariant: A wait opens its own bounded source, checks the deadline before and after synchronous filter evaluation,
 * rejects invalid filter return values, and stops intake on completion, timeout, interruption or client shutdown.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import { ClientClosedError, ConfigurationError } from "#sdk/errors"
import type { EventBufferOptions, EventMap, EventName, EventWaitOptions } from "#sdk/events"
import { EventWaitError, type EventOverflowError, type RegistrationError } from "#sdk/message-errors"
import type { Message, MessageCore } from "#sdk/messages"
import { nowMs } from "../clock.js"
import { readInput } from "../defects.js"
import { withDeadline } from "../effect-failures.js"
import type { EventBus } from "../events.js"
import { discardInvalidCallbackReturn } from "../invalid-callback-return.js"
import { eventWaitSettings } from "./options.js"
import type { EventSource } from "./source.js"

/** One internal single-consumption event wait */
interface EventWaitSource<T> {
    stop(): void
    wait(): Effect.Effect<T, EventWaitError | EventOverflowError | ClientClosedError>
}

interface WaitSettings<T> {
    readonly buffer: EventBufferOptions
    readonly filter: ((event: T) => boolean) | undefined
    readonly timeoutMs: number
}

class EventWait<T> implements EventWaitSource<T> {
    #stopped = false
    #filter: ((event: T) => boolean) | undefined

    constructor(
        private readonly source: EventSource<T>,
        filter: ((event: T) => boolean) | undefined,
        private readonly deadline: number,
        private readonly clock: Clock.Clock,
    ) {
        this.#filter = filter
    }

    stop() {
        if (this.#stopped) return
        this.#stopped = true
        this.#filter = undefined
        this.source.stop()
    }

    #now() {
        return nowMs(this.clock)
    }

    #expired() {
        return this.#now() >= this.deadline
    }

    #accept(event: T): boolean | EventWaitError {
        if (!this.#filter) return true
        let accepted: unknown
        try {
            accepted = this.#filter(event)
        } catch (error) {
            return new EventWaitError("filter", { cause: error })
        }
        discardInvalidCallbackReturn(accepted)
        return typeof accepted === "boolean" ? accepted : new EventWaitError("filter")
    }

    wait(): Effect.Effect<T, EventWaitError | EventOverflowError | ClientClosedError> {
        return Effect.suspend(() => {
            const remaining = this.deadline - this.#now()
            if (remaining <= 0) {
                this.stop()
                return Effect.fail(new EventWaitError("timeout"))
            }
            const waiter = this
            const wait = Effect.gen(function* () {
                while (true) {
                    const event = yield* waiter.source.take()
                    if (event === null) return yield* Effect.fail(new ClientClosedError())
                    if (waiter.#expired()) return yield* Effect.fail(new EventWaitError("timeout"))
                    const accepted = waiter.#accept(event)
                    if (accepted instanceof EventWaitError) return yield* Effect.fail(accepted)
                    if (waiter.#expired()) return yield* Effect.fail(new EventWaitError("timeout"))
                    if (accepted) return event
                }
            })
            return wait.pipe(
                withDeadline(Math.max(1, Math.ceil(remaining)), () => new EventWaitError("timeout")),
                Effect.ensuring(Effect.sync(() => this.stop())),
            )
        })
    }
}

function openEventWait<T>(
    openSource: (buffer: EventBufferOptions) => Effect.Effect<EventSource<T>, RegistrationError>,
    readSettings: () => WaitSettings<T> | ConfigurationError,
): Effect.Effect<EventWaitSource<T>, RegistrationError> {
    return Clock.clockWith((clock) =>
        Effect.gen(function* () {
            const settings = yield* readInput(readSettings)
            if (settings instanceof ConfigurationError) return yield* Effect.fail(settings)
            const source = yield* openSource(settings.buffer)
            const now = nowMs(clock)
            return new EventWait(source, settings.filter, now + settings.timeoutMs, clock)
        }),
    )
}

function runEventWait<T>(
    open: Effect.Effect<EventWaitSource<T>, RegistrationError>,
): Effect.Effect<T, RegistrationError | EventWaitError | EventOverflowError> {
    return Effect.scoped(
        Effect.acquireRelease(open, (source) => Effect.sync(() => source.stop())).pipe(
            Effect.flatMap((source) => source.wait()),
        ),
    )
}

/** One lazy wait. Its internal scope releases intake on completion, timeout, interruption or client shutdown */
export function waitForEvent<K extends EventName, M extends MessageCore = Message>(
    bus: EventBus<M>,
    event: K,
    options?: EventWaitOptions<K, M>,
    allowSignal = false,
): Effect.Effect<EventMap<M>[K], RegistrationError | EventWaitError | EventOverflowError> {
    // A one-shot wait on a closing client keeps its distinct ClientClosedError failure
    return runEventWait<EventMap<M>[K]>(
        openEventWait<EventMap<M>[K]>(
            (buffer) => bus.open<K>(event, buffer, { whenClosed: "fail" }),
            () => eventWaitSettings<K, M>(options, allowSignal),
        ),
    )
}
