/**
 * Client lifecycle phase, shard runtime map and state observer subscriptions.
 * Invariant: Configuration, shutdown state and aggregate connection state stay consistent in one tagged lifecycle union,
 * state listeners receive the current state immediately on registration, and terminal closure wipes the bot token and
 * clears all state observer sets.
 * Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import type * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import type * as Exit from "effect/Exit"
import type * as Fiber from "effect/Fiber"
import * as Queue from "effect/Queue"
import * as Redacted from "effect/Redacted"
import * as Stream from "effect/Stream"
import type { ConnectionState } from "#sdk/client"
import { ConfigurationError, type ConnectionFailure } from "#sdk/errors"
import type { MessageCore } from "#sdk/messages"
import type { ShardState } from "#sdk/sharding"
import type { Configuration } from "../configuration.js"
import { inputId } from "../decode/primitives.js"
import { guildShardId, type ShardPlan } from "../sharding.js"
import {
    clearShardGuildResources,
    closeClientResources,
    gapShardResources,
    type ClientResourceOwners,
} from "./caches.js"
import type { ShardRuntime } from "./shard-loop.js"

/** Connection states while the client is open or draining before permanent closure */
export type LiveConnectionState = "Disconnected" | "Connecting" | "Connected" | "Recovering"

/** Client lifecycle phase so configuration, shutdown state and connection state cannot contradict each other */
export type ClientLifecycle<M extends MessageCore> =
    | {
          readonly kind: "open"
          state: LiveConnectionState
          readonly configuration: Configuration<M>
          managed: boolean
          everStarted: boolean
      }
    | {
          readonly kind: "draining"
          state: LiveConnectionState
          readonly configuration: Configuration<M>
          readonly everStarted: boolean
          readonly done: Deferred.Deferred<void>
      }
    | {
          readonly kind: "closing"
          readonly configuration: Configuration<M>
          readonly everStarted: boolean
          explicitShutdown: Deferred.Deferred<void> | undefined
          saveOnClose: ReadonlySet<number> | undefined
      }
    | {
          readonly kind: "closed"
          readonly explicitShutdown: Deferred.Deferred<void> | undefined
      }

/** Per-start worker supervision state, pairing readiness, resharding and exit outcomes with one start */
export interface WorkerRun {
    groupReady: boolean
    /** The shard whose 4011 closure started a move to a larger plan, until the new plan is adopted */
    reshardShard: number | undefined
    /** Final exit of the worker once supervision and any worker-owned cleanup settle */
    exit: Exit.Exit<void, ConnectionFailure> | undefined
    /** Service cleanup exit when an explicit shutdown interrupted a ready or defective worker */
    cleanup: Exit.Exit<void> | undefined
}

export interface ActiveWorker {
    readonly fiber: Fiber.Fiber<void>
    readonly run: WorkerRun
}

/** Owns the client's lifecycle phase, shard runtimes, shard plan and state observer registries */
export class ClientState<M extends MessageCore> {
    lifecycle: ClientLifecycle<M>
    /** Known shard plan. An automatic plan stays undefined until the first connect computes it */
    plan: ShardPlan | undefined
    /** Hash binding this client's cache snapshots to its bot token and Fluxer instance */
    readonly clientFingerprint: string | undefined
    /** Whether the client reached Connected across every assigned shard during an active session */
    everConnected = false
    readonly shards = new Map<number, ShardRuntime>()
    readonly shardListeners = new Map<number, Set<(state: ConnectionState) => void>>()
    readonly listeners = new Set<(state: ConnectionState) => void>()
    worker: ActiveWorker | undefined
    readonly terminal = Deferred.makeUnsafe<void, ConnectionFailure>()
    /** The last session number given to a shard, which a new plan's shards continue from */
    #sessionEpochs = 0
    readonly #resources: ClientResourceOwners<M>
    readonly #scaleRest: (shardCount: number) => void

    constructor(options: {
        readonly configuration: Configuration<M>
        readonly resources: ClientResourceOwners<M>
        readonly scaleRest: (shardCount: number) => void
        readonly clientFingerprint?: string | undefined
    }) {
        this.lifecycle = {
            kind: "open",
            state: "Disconnected",
            configuration: options.configuration,
            managed: false,
            everStarted: false,
        }
        this.clientFingerprint = options.clientFingerprint
        this.#resources = options.resources
        this.#scaleRest = options.scaleRest
    }

    closingOrClosed(): boolean {
        return this.lifecycle.kind === "closing" || this.lifecycle.kind === "closed"
    }

    activeConfiguration(): Configuration<M> | undefined {
        return this.lifecycle.kind === "open" || this.lifecycle.kind === "draining"
            ? this.lifecycle.configuration
            : undefined
    }

    get connectionState(): ConnectionState {
        switch (this.lifecycle.kind) {
            case "open":
            case "draining":
                return this.lifecycle.state
            case "closing":
                return "Closing"
            case "closed":
                return "Closed"
        }
    }

    get gatewayLatencyMs(): number | null {
        if (this.connectionState !== "Connected") return null
        let maximum = 0
        for (const shard of this.shards.values()) {
            if (shard.latency === null) return null
            maximum = Math.max(maximum, shard.latency)
        }
        return maximum
    }

    shardStates(): readonly ShardState[] {
        return Object.freeze(
            [...this.shards.values()].map((shard) =>
                Object.freeze({
                    shardId: shard.shardId,
                    state: shard.state,
                    gatewayLatencyMs: shard.latency,
                    sessionEpoch: shard.sessionEpoch,
                    recovery:
                        shard.recovery === null
                            ? null
                            : Object.freeze({
                                  phase: shard.recovery.phase,
                                  attempt: shard.recovery.attempt,
                                  retryDelayMs: shard.recovery.retryDelayMs,
                              }),
                }),
            ),
        )
    }

    nextSessionEpoch(): number {
        return ++this.#sessionEpochs
    }

    /**
     * Record the known plan, replace the shard runtimes and size REST concurrency for the local shard count. Called at
     * creation, when an automatic plan is computed and when an automatic plan moves to a larger one
     */
    adoptPlan(plan: ShardPlan, state: ConnectionState): void {
        this.plan = plan
        this.shards.clear()
        this.#scaleRest(plan.shardIds.length)
        for (const shardId of plan.shardIds)
            this.shards.set(shardId, {
                shardId,
                state,
                latency: null,
                recovery: null,
                session: { id: undefined, sequence: null },
                submit: undefined,
                gatewayUrl: undefined,
                sessionEpoch: 0,
            })
    }

    shardIdForGuild(guildId: string): number | undefined {
        if (this.plan === undefined) return undefined
        const id = guildShardId(guildId, this.plan.totalShards)
        return this.shards.has(id) ? id : undefined
    }

    /** The public client.shardIdForGuild: shardIdForGuild after checking the caller's ID */
    ownedShardForGuild(guildId: unknown): number | undefined {
        const id = inputId(guildId)
        if (id === undefined)
            throw new ConfigurationError(
                "guildId",
                "Guild IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
            )
        return this.shardIdForGuild(id)
    }

    gatewayState(guildId?: string): ConnectionState {
        const current = this.connectionState
        if (guildId === undefined) return current
        if (current === "Closing" || current === "Closed") return current
        const id = this.shardIdForGuild(guildId)
        return id === undefined ? "Disconnected" : this.shards.get(id)!.state
    }

    subscribe(listener: (state: ConnectionState) => void): () => void {
        if (this.lifecycle.kind !== "closed") this.listeners.add(listener)
        listener(this.connectionState)
        return () => {
            this.listeners.delete(listener)
        }
    }

    subscribeShard(shardId: number, listener: (state: ConnectionState) => void): () => void {
        const shard = this.shards.get(shardId)
        if (shard === undefined) {
            const current = this.connectionState
            listener(current === "Closing" || current === "Closed" ? current : "Disconnected")
            return () => {}
        }
        let listeners = this.shardListeners.get(shardId)
        if (!listeners) this.shardListeners.set(shardId, (listeners = new Set()))
        if (this.lifecycle.kind !== "closed") listeners.add(listener)
        const current = this.connectionState
        listener(current === "Closing" || current === "Closed" ? current : shard.state)
        return () => {
            listeners.delete(listener)
            // A move to a larger plan replaces the listener sets, and a new set for the same ID must stay
            if (!listeners.size && this.shardListeners.get(shardId) === listeners) this.shardListeners.delete(shardId)
        }
    }

    subscribeGateway(guildId: string | undefined, listener: (state: ConnectionState) => void): () => void {
        if (guildId === undefined) return this.subscribe(listener)
        const id = this.shardIdForGuild(guildId)
        if (id === undefined) {
            listener(this.gatewayState(guildId))
            return () => {}
        }
        return this.subscribeShard(id, listener)
    }

    observeState(): Stream.Stream<ConnectionState> {
        const state = this
        return Stream.unwrap(
            Effect.gen(function* () {
                const queue = yield* Queue.sliding<ConnectionState, Cause.Done>(1)
                let initial: ConnectionState | undefined
                const unsubscribe = state.subscribe((next) => {
                    if (initial === undefined) initial = next
                    else Queue.offerUnsafe(queue, next)
                    if (next === "Closed") Queue.endUnsafe(queue)
                })
                yield* Effect.addFinalizer(() => Effect.sync(unsubscribe).pipe(Effect.andThen(Queue.shutdown(queue))))
                return Stream.concat(Stream.succeed(initial!), Stream.fromQueue(queue))
            }),
        )
    }

    shardGuilds(shardId: number): (guildId: string | null | undefined) => boolean {
        const totalShards = this.plan?.totalShards ?? 1
        return (guildId: string | null | undefined) =>
            guildId === undefined || (guildId === null ? shardId === 0 : guildShardId(guildId, totalShards) === shardId)
    }

    gapShard(shardId: number, resumable: boolean): void {
        gapShardResources({
            owners: this.#resources,
            shardId,
            affects: this.shardGuilds(shardId),
            resumable,
        })
    }

    clearShardGuilds(shardId: number): void {
        clearShardGuildResources(this.#resources, this.shardGuilds(shardId))
    }

    setShardState(shard: ShardRuntime, next: ConnectionState): void {
        if (this.closingOrClosed() || shard.state === next) return
        if (next === "Recovering") this.gapShard(shard.shardId, true)
        shard.state = next
        if (next !== "Connected") shard.latency = null
        for (const listener of this.shardListeners.get(shard.shardId) ?? []) listener(next)
        if ([...this.shards.values()].every((value) => value.state === "Connected")) {
            if (this.worker) this.worker.run.groupReady = true
            this.setLiveState("Connected")
        } else this.setLiveState(this.worker?.run.groupReady ? "Recovering" : "Connecting")
    }

    resetShards(next: "Disconnected" | "Closing" | "Closed"): void {
        for (const shard of this.shards.values()) {
            shard.state = next
            shard.latency = null
            if (next !== "Closing") shard.session = { id: undefined, sequence: null }
            shard.recovery = null
            for (const listener of this.shardListeners.get(shard.shardId) ?? []) listener(next)
        }
    }

    setLiveState(next: LiveConnectionState): void {
        if (this.lifecycle.kind !== "open" && this.lifecycle.kind !== "draining") return
        if (next === "Connected") this.everConnected = true
        if (this.lifecycle.state === next) return
        if (next === "Disconnected") {
            // A reusable startup can have delivered events from a ready sibling before the group failed
            for (const shard of this.shards.values())
                if (shard.state === "Connected" || shard.state === "Recovering") this.gapShard(shard.shardId, false)
            this.everConnected = false
        }
        this.lifecycle.state = next
        if (next === "Disconnected") this.resetShards("Disconnected")
        for (const listener of this.listeners) listener(next)
    }

    /**
     * Enter closing once. The stopWork callback interrupts handlers and scheduled tasks first, while the client already
     * refuses new work and before resources and listeners such as collectors fail what those handlers wait for. A handler
     * that closure ends is therefore interrupted, never resumed with a ClientClosedError it would then report as its own
     */
    enterClosing(stopWork: () => void, saveOnClose?: ReadonlySet<number>): void {
        const current = this.lifecycle
        if (current.kind === "closing" || current.kind === "closed") return
        this.lifecycle = {
            kind: "closing",
            configuration: current.configuration,
            everStarted: current.everStarted,
            explicitShutdown: current.kind === "draining" ? current.done : undefined,
            saveOnClose,
        }
        stopWork()
        closeClientResources(this.#resources)
        this.resetShards("Closing")
        for (const listener of this.listeners) listener("Closing")
    }

    finish(onStop: () => void): void {
        const current = this.lifecycle
        if (current.kind === "closed") return
        onStop()
        Redacted.wipeUnsafe(current.configuration.token)
        closeClientResources(this.#resources)
        const explicitShutdown =
            current.kind === "closing"
                ? current.explicitShutdown
                : current.kind === "draining"
                  ? current.done
                  : undefined
        this.lifecycle = { kind: "closed", explicitShutdown }
        this.worker = undefined
        this.resetShards("Closed")
        for (const listener of this.listeners) listener("Closed")
        this.listeners.clear()
        this.shardListeners.clear()
    }
}
