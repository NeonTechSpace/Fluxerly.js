/**
 * Shared collector engine: Bounded pending queue, deadlines, abort/connection lifecycle, sequential callback worker
 * and terminal cleanup shared by message and reaction collectors.
 * Invariant: Terminal cleanup releases listeners, timers, queued payloads, adapter state and callbacks while preserving
 * cleanup defects and the first recorded terminal outcome.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Cause from "effect/Cause"
import type * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as Fiber from "effect/Fiber"
import type { ConnectionState, OperationOptions } from "#sdk/client"
import { CollectorError, type CollectorFailure, type CollectorRegistrationError } from "#sdk/collectors"
import { ClientClosedError, ConfigurationError } from "#sdk/errors"
import type { EventName } from "#sdk/events"
import type { MessageCore, MessageReference } from "#sdk/messages"
import type { ClientOwner } from "./client.js"
import { omitOwnedWorker, withOwnedWorker } from "./client/ownership.js"
import { inputGatewayId, record } from "./decode/primitives.js"
import { readCaller, readInput, thrownCause } from "./defects.js"
import { messageIds, primaryError, type FailureReporter } from "./failures.js"
import { discardInvalidCallbackReturn } from "./invalid-callback-return.js"
import type { ClientLogger } from "./logging.js"
import type { LogicalScheduler, LogicalTimer } from "./logical-scheduler.js"
import { omitRejectionScope } from "./rejection-scope.js"

/** Successful stop condition shared by message and reaction collectors */
type CollectorEndReason = "limit" | "timeout" | "idle" | "stopped"

/** Shared validated configuration consumed by CollectorEngine */
export interface CollectorConfig<Item> {
    readonly maxItems: number
    readonly maxBytes: number
    readonly timeoutMs: number
    readonly idleMs: number | undefined
    readonly maxPendingMessages: number
    readonly maxPendingBytes: number
    readonly guildId?: string
    readonly filter?: (item: Item) => boolean
    readonly signal?: OperationOptions["signal"]
}

/** Collector-specific hooks plugged into CollectorEngine */
interface CollectorAdapter<
    Payload extends { readonly guildId?: string },
    Item extends MessageReference,
    Result,
    M extends MessageCore,
> {
    readonly timerName: string
    readonly defaultEvent: EventName
    readonly droppedMessage: string
    readonly fields: Record<string, string>
    readonly failedMessage: (error: CollectorError) => string
    track(owner: ClientOwner<M>): () => void
    listen(
        owner: ClientOwner<M>,
        offer: (payload: Payload, bytes: number, event?: EventName) => void,
        shardId: number | undefined,
    ): () => void
    expand(payload: Payload, event: EventName): readonly Item[]
    accept(item: Item): boolean
    onAccepted?(item: Item): void
    onFinish?(): void
    buildResult(items: readonly Item[], reason: CollectorEndReason): Result
}

/** The trimmed community ID a collector can filter on, or undefined when the value is not one: A nonzero decimal no
 * greater than 9223372036854775807, the largest ID Fluxer issues, as gateway commands read it
 */
const guildId = (value: unknown): string | undefined => inputGatewayId(value)

/** Read the stack getter so V8 formats and caches the string, releasing captured call frames */
const formatErrorStack = (error: Error): string | undefined => error.stack

/** Why a collector limit option is invalid, naming the option and, for the timers, the largest accepted value */
export function collectorBudgetMessage(key: string): string {
    return `The collector option ${JSON.stringify(key)} must be a positive safe integer${key === "timeoutMs" || key === "idleMs" ? " of at most 2147483647 ms" : ""}`
}

/** Copy each supplied collector budget over its default, returning the failure for the first invalid one */
export function readCollectorBudgets<K extends ConfigurationError["field"]>(
    input: Record<string, unknown>,
    result: Record<K, number | undefined>,
): ConfigurationError | undefined {
    for (const key of Object.keys(result) as K[]) {
        const value = input[key]
        if (value === undefined) continue
        if (
            typeof value !== "number" ||
            !Number.isSafeInteger(value) ||
            value <= 0 ||
            ((key === "timeoutMs" || key === "idleMs") && value > 2_147_483_647)
        )
            return new ConfigurationError(key, collectorBudgetMessage(key))
        result[key] = value
    }
    return undefined
}

/** Validate an optional collector guildId */
export function validateCollectorGuildId(value: unknown): string | undefined | ConfigurationError {
    if (value === undefined) return undefined
    const trimmed = guildId(value)
    if (trimmed !== undefined) return trimmed
    return new ConfigurationError(
        "guildId",
        "Guild ID must be a positive decimal string no greater than 9223372036854775807, because JavaScript numbers cannot hold Fluxer IDs exactly",
    )
}

/** Validate an optional collector AbortSignal */
export function validateCollectorSignal(
    signal: unknown,
): NonNullable<OperationOptions["signal"]> | undefined | ConfigurationError {
    if (signal === undefined) return undefined
    if (
        !record(signal) ||
        typeof signal.aborted !== "boolean" ||
        typeof signal.addEventListener !== "function" ||
        typeof signal.removeEventListener !== "function"
    )
        return new ConfigurationError("signal", "Collector signal must be an AbortSignal", {
            hint: "Pass controller.signal from an AbortController, or AbortSignal.timeout(ms)",
        })
    return signal as unknown as NonNullable<OperationOptions["signal"]>
}

/** Verify client lifecycle, signal abort state and target shard readiness before starting a collector */
export function checkCollectorReady<M extends MessageCore>(
    owner: ClientOwner<M>,
    config: { readonly guildId?: string; readonly signal?: OperationOptions["signal"] },
): Effect.Effect<void, CollectorRegistrationError> {
    return Effect.gen(function* () {
        // Misuse is checked first. A closing client is a shutdown race, which the bindings return as a failed handle
        if (owner.state === "Closing" || owner.state === "Closed") return yield* Effect.fail(new ClientClosedError())
        if (yield* readInput(() => config.signal?.aborted)) return yield* Effect.interrupt
        if (config.guildId === undefined) {
            if (owner.state !== "Connected") return yield* Effect.fail(new CollectorError("notConnected"))
        } else if (
            owner.shardIdForGuild(config.guildId) === undefined ||
            owner.gatewayState(config.guildId) !== "Connected"
        )
            return yield* Effect.fail(new CollectorError("notConnected"))
    })
}

/** Generic collector lifecycle engine parameterized by payload, item and result adapters */
export class CollectorEngine<
    Payload extends { readonly guildId?: string },
    Item extends MessageReference,
    Result,
    M extends MessageCore,
> {
    readonly closed = Deferred.makeUnsafe<Result, CollectorFailure>()
    #active = true
    #closedByClient = false
    #pending: { payload: Payload; bytes: number; event: EventName }[] = []
    #pendingBytes = 0
    #current: readonly Item[] = []
    #currentIndex = 0
    #items: Item[] = []
    #bytes = 0
    #timer: LogicalTimer | undefined
    #drain: ReturnType<typeof setImmediate> | undefined
    #release: (() => void) | undefined
    #config: CollectorConfig<Item> | undefined
    #adapter: CollectorAdapter<Payload, Item, Result, M> | undefined
    readonly #deadline: number
    #idleDeadline: number
    #busy = false
    #next = Deferred.makeUnsafe<Item>()
    #worker: Fiber.Fiber<void> | undefined
    #outcome: Exit.Exit<Result, CollectorFailure> | undefined
    #untrack: (() => void) | undefined
    #logger: ClientLogger | undefined
    #failures: FailureReporter | undefined

    constructor(
        config: CollectorConfig<Item>,
        adapter: CollectorAdapter<Payload, Item, Result, M>,
        private readonly logical: LogicalScheduler,
    ) {
        this.#config = config
        this.#adapter = adapter
        const now = this.#now()
        this.#deadline = now + config.timeoutMs
        this.#idleDeadline = config.idleMs === undefined ? Infinity : now + config.idleMs
    }

    owns(fiberId: number): boolean {
        return this.#worker?.id === fiberId
    }

    run<E, R>(owner: ClientOwner<M>, handler: (item: Item) => Effect.Effect<unknown, E, R>) {
        const engine = this
        return Effect.gen(function* () {
            engine.#untrack = engine.#adapter!.track(owner)
            engine.#logger = owner.logging
            engine.#failures = owner.failures
            const work = Effect.withFiber((fiber) =>
                Effect.gen(function* () {
                    while (engine.#active) {
                        const item = yield* Deferred.await(engine.#next)
                        engine.#next = Deferred.makeUnsafe<Item>()
                        yield* withOwnedWorker(Effect.scoped(Effect.suspend(() => handler(item))), {
                            kind: "collector",
                            owner: owner.events.callbackRuns,
                            fiber,
                            onSelfShutdown: () => engine.fail(new ClientClosedError()),
                        }).pipe(
                            Effect.catchCause((cause) => {
                                // A closing client ends the wait a callback is in before it reaches this collector, so the
                                // closure ends the collection here instead of counting as the callback's own failure
                                if (engine.#active && (owner.state === "Closing" || owner.state === "Closed"))
                                    engine.fail(new ClientClosedError())
                                return !engine.#active
                                    ? Cause.hasDies(cause)
                                        ? Effect.failCause(
                                              Cause.fromReasons<never>(
                                                  cause.reasons.filter((reason) => reason._tag !== "Fail"),
                                              ),
                                          )
                                        : Effect.void
                                    : Effect.sync(() => engine.fail(engine.#handlerFailure(cause), { cause, item }))
                            }),
                        )
                        engine.#busy = false
                        if (!engine.#active) return
                        if (engine.#expired()) return
                        if (engine.#items.length === engine.#config!.maxItems) engine.#succeed("limit")
                        else engine.#scheduleDrain()
                    }
                }),
            ).pipe(
                Effect.interruptible,
                Effect.onExit((exit) => Effect.sync(() => engine.#workerFinished(exit))),
            )
            // Drop any live handler worker/rejection state at fork time so callbacks neither inherit nor pin it
            engine.#worker = yield* Effect.forkIn(work, owner.scope, { uninterruptible: true }).pipe(
                Effect.updateContext(
                    (current: Context.Context<R>) =>
                        omitRejectionScope(omitOwnedWorker(current as Context.Context<never>)) as Context.Context<R>,
                ),
            )
        })
    }

    start(owner: ClientOwner<M>) {
        // Filter failures need these even when no callback worker runs
        this.#logger = owner.logging
        this.#failures = owner.failures
        const config = this.#config!
        const adapter = this.#adapter!
        const signal = config.signal
        const abort = () => this.#finish(Exit.interrupt())
        const shardId = config.guildId === undefined ? undefined : owner.shardIdForGuild(config.guildId)
        const intake = adapter.listen(owner, this.#offer.bind(this), shardId)
        let state: (() => void) | undefined
        this.#release = () => {
            intake()
            state?.()
            readCaller(() => signal?.removeEventListener("abort", abort))
        }
        try {
            state =
                config.guildId === undefined
                    ? owner.subscribe(this.#stateChanged.bind(this))
                    : owner.subscribeGateway(config.guildId, this.#stateChanged.bind(this))
            if (!this.#active) state()
            readCaller(() => signal?.addEventListener("abort", abort, { once: true }))
            if (readCaller(() => signal?.aborted)) abort()
            if (this.#active) this.#scheduleDeadline()
        } catch (error) {
            this.#finish(Exit.failCause(thrownCause(error)))
            throw error
        }
    }

    stop() {
        this.#succeed("stopped")
    }

    /** End the collector with a failure. A failed application filter or callback is also reported with its original
     * value through the client's onError, or logged at Error, while waitForClose still returns the CollectorError
     */
    fail(error: CollectorFailure, source?: { readonly cause?: Cause.Cause<unknown>; readonly item?: Item }) {
        if (this.#active && error instanceof ClientClosedError) this.#closedByClient = true
        if (this.#active && error instanceof CollectorError && error.reason !== "connectionLost") {
            const adapter = this.#adapter
            if ((error.reason === "handler" || error.reason === "filter") && this.#failures) {
                // The result keeps this error. Serializing its stack now releases the frames V8 captured with it, whose
                // closures would otherwise keep the failed item and callbacks alive for as long as the result is held
                formatErrorStack(error)
                this.#failures.report({
                    kind: error.reason === "filter" ? "filter" : "collector",
                    error: error.cause ?? error,
                    cause: source?.cause,
                    message: source?.item === undefined ? undefined : messageIds(source.item),
                })
            } else if (adapter !== undefined)
                this.#logger?.log({
                    level: "warn",
                    category: "collectors",
                    code: "collectors.failed",
                    message: adapter.failedMessage(error),
                    fields: { reason: error.reason, ...adapter.fields },
                    error,
                    origin: error.reason === "handler" || error.reason === "filter" ? "application" : "sdk",
                })
        }
        this.#finish(Exit.fail(error))
    }

    #now() {
        return this.logical.now()
    }

    #handlerFailure(cause: Cause.Cause<unknown>) {
        return new CollectorError("handler", null, null, { cause: primaryError(cause) })
    }

    #workerFinished(exit: Exit.Exit<void, unknown>) {
        if (this.#active) this.stop()
        this.#worker = undefined
        if (Exit.isFailure(exit) && Cause.hasDies(exit.cause)) {
            const cause = Cause.fromReasons<CollectorFailure>(
                exit.cause.reasons.filter((reason) => reason._tag === "Die"),
            )
            this.#outcome = Exit.failCause(
                Cause.combine(
                    this.#outcome && Exit.isFailure(this.#outcome) ? this.#outcome.cause : Cause.empty,
                    cause,
                ),
            )
        }
        this.#complete()
    }

    #stateChanged(state: ConnectionState) {
        if (state === "Recovering" || state === "Disconnected") this.fail(new CollectorError("connectionLost"))
        else if (state === "Closing" || state === "Closed") this.fail(new ClientClosedError())
    }

    #scheduleDeadline() {
        this.#timer = this.logical.set(
            () => {
                this.#timer = undefined
                this.#guard(() => {
                    if (!this.#expired()) this.#scheduleDeadline()
                })
            },
            Math.max(1, Math.ceil(Math.min(this.#deadline, this.#idleDeadline) - this.#now())),
            this.#adapter!.timerName,
        )
    }

    #expired() {
        if (this.#now() < Math.min(this.#deadline, this.#idleDeadline)) return false
        this.#succeed(this.#idleDeadline < this.#deadline ? "idle" : "timeout")
        return true
    }

    #guard(work: () => void) {
        if (!this.#active) return
        try {
            work()
        } catch (error) {
            this.#finish(Exit.die(error))
        }
    }

    #offer(payload: Payload, bytes: number, event?: EventName) {
        if (!this.#active) return
        const adapter = this.#adapter!
        const eventName = event ?? adapter.defaultEvent
        if (this.#busy && this.#items.length === this.#config!.maxItems) {
            // The collector is full and finishing its last callback, so later events cannot join the result
            this.#logger?.drop(
                { event: "collector", eventName },
                {
                    level: "debug",
                    category: "collectors",
                    code: "collectors.dropped",
                    message: adapter.droppedMessage,
                    fields: adapter.fields,
                },
            )
            return
        }
        try {
            if (this.#expired()) return
            const config = this.#config!
            if (config.guildId !== undefined && payload.guildId !== undefined && payload.guildId !== config.guildId)
                return
            const limit =
                this.#pending.length >= config.maxPendingMessages
                    ? "maxPendingMessages"
                    : bytes > config.maxPendingBytes - this.#pendingBytes
                      ? "maxPendingBytes"
                      : undefined
            if (limit) return this.fail(new CollectorError("overflow", limit, config[limit]))
            this.#pending.push({ payload, bytes, event: eventName })
            this.#pendingBytes += bytes
            this.#scheduleDrain()
        } catch (error) {
            this.#finish(Exit.die(error))
        }
    }

    #scheduleDrain() {
        if (this.#busy || !this.#active) return
        // Do not create this callback inside offer: Retained error stacks can keep its closure and the offered payload alive
        this.#drain ??= setImmediate(() => {
            this.#drain = undefined
            this.#guard(() => this.#consume())
        })
    }

    #consume() {
        while (this.#active && (this.#current.length || this.#pending.length)) {
            if (this.#expired()) return
            if (!this.#current.length) {
                const { payload, bytes, event } = this.#pending.shift()!
                this.#pendingBytes -= bytes
                this.#current = this.#adapter!.expand(payload, event)
                this.#currentIndex = 0
            }
            while (this.#current.length) {
                const item = this.#current[this.#currentIndex++]!
                if (this.#currentIndex === this.#current.length) {
                    this.#current = []
                    this.#currentIndex = 0
                }
                if (this.#expired()) return
                if (!this.#adapter!.accept(item)) continue
                const config = this.#config!
                let accepted: unknown
                try {
                    accepted = config.filter ? config.filter(item) : true
                } catch (error) {
                    return this.fail(new CollectorError("filter", null, null, { cause: error }), { item })
                }
                discardInvalidCallbackReturn(accepted)
                if (!this.#active) return
                if (this.#expired()) return
                if (typeof accepted !== "boolean") return this.fail(new CollectorError("filter"), { item })
                if (!accepted) continue
                const size = Buffer.byteLength(JSON.stringify(item))
                if (this.#expired()) return
                if (size > config.maxBytes - this.#bytes)
                    return this.fail(new CollectorError("overflow", "maxBytes", config.maxBytes))
                this.#items.push(item)
                this.#adapter!.onAccepted?.(item)
                this.#bytes += size
                // Renewal only moves the quiet deadline later. The existing timer rechecks it before completing
                if (config.idleMs !== undefined) this.#idleDeadline = this.#now() + config.idleMs
                if (this.#worker) {
                    this.#busy = true
                    Deferred.doneUnsafe(this.#next, Effect.succeed(item))
                    return
                }
                if (this.#items.length === config.maxItems) return this.#succeed("limit")
            }
        }
    }

    #succeed(reason: CollectorEndReason) {
        if (this.#active) this.#finish(Exit.succeed(this.#adapter!.buildResult(this.#items, reason)))
    }

    #finish(outcome: Exit.Exit<Result, CollectorFailure>) {
        if (!this.#active) return
        this.#active = false
        this.logical.clear(this.#timer)
        if (this.#drain !== undefined) clearImmediate(this.#drain)
        this.#timer = undefined
        this.#drain = undefined
        this.#pending = []
        this.#current = []
        this.#currentIndex = 0
        this.#items = []
        this.#bytes = this.#pendingBytes = 0
        this.#config = undefined
        const adapter = this.#adapter
        this.#adapter = undefined
        adapter?.onFinish?.()
        const release = this.#release
        this.#release = undefined
        try {
            release?.()
        } catch (error) {
            outcome = Exit.failCause(
                Cause.combine(Exit.isFailure(outcome) ? outcome.cause : Cause.empty, thrownCause(error)),
            )
        }
        this.#outcome = outcome
        if (this.#worker) this.#worker.interruptUnsafe()
        else this.#complete()
    }

    #complete() {
        // A collector closed by client shutdown stays tracked until shutdown collects its cleanup outcome
        if (!this.#closedByClient) this.#untrack?.()
        this.#untrack = undefined
        this.#logger = undefined
        this.#failures = undefined
        this.#next = Deferred.makeUnsafe<Item>()
        const outcome = this.#outcome
        this.#outcome = undefined
        if (outcome) Deferred.doneUnsafe(this.closed, outcome)
    }
}
