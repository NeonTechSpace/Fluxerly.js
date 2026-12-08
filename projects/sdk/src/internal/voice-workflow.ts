/**
 * Engine-agnostic voice signaling workflows: Correlated voice.joinAndWait and cached voice-state / region readers.
 * Invariant: The joinVoiceAndWait workflow serializes concurrent joins per shard so uncorrelated GATEWAY_ERROR
 * refusals never cross-fail another join, tracks unresolved timed-out or interrupted post-send joins per shard until a
 * late grant, queued notice, refusal, disconnect or close clears them, records absorbed stale grants and queued notices
 * per shard so queued callers never accept a timed-out retry's late reply, defers an opcode 12 refusal that consumes a
 * stale join until a grant, VOICE_JOIN_QUEUED, another refusal or deadline resolves the active join, treats
 * VOICE_JOIN_QUEUED as resolving the queued opcode 4 and releases the shard permit immediately so retries or other
 * joins are not blocked, registers voiceServerUpdate, voiceJoinQueued, gatewayError and shard-state listeners before
 * sending opcode 4 and tears down every listener once no join or stale entry remains.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import type { ConnectionState } from "#sdk/client"
import { ClientClosedError } from "#sdk/errors"
import type { GatewayErrorEvent, GuildVoiceState, VoiceState } from "#sdk/events"
import { InputValidationFailure, inputValidationFailure } from "#sdk/input-validation"
import { EventOverflowError } from "#sdk/message-errors"
import type { VoiceJoinQueued } from "#sdk/stages"
import {
    VoiceError,
    type RtcRegion,
    type VoiceFailure,
    type VoiceJoinInput,
    type VoiceOperation,
    type VoiceServerUpdate,
} from "#sdk/voice"
import { inputId, record } from "./decode/primitives.js"
import {
    validateVoiceCacheConnectionId,
    validateVoiceJoin,
    validateVoiceJoinWaitOptions,
    validateVoiceScopeGuildId,
} from "./decode/voice.js"
import { readCaller, suspendMarked } from "./defects.js"
import { failures, holdsReason, keepConvertedFailures, mapFailureCause } from "./effect-failures.js"
import type { EventSource } from "./events.js"
import { isSubmitFailure, type SubmitFailure } from "./gateway/commands.js"
import { Opcode } from "./protocol/gateway.js"
import { guildShardId } from "./sharding.js"
import type { VoiceStateCache } from "./voice-cache.js"

/** Minimal client capabilities required to execute voice.joinAndWait */
export interface VoiceJoinWaitHost {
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
        readonly subscribeGateway: (
            guildId: string | undefined,
            listener: (state: ConnectionState) => void,
        ) => () => void
        readonly subscribeShard?:
            ((shardId: number, listener: (state: ConnectionState) => void) => () => void) | undefined
    }
    readonly events: {
        open(
            event: "voiceServerUpdate",
            options?: undefined,
            behavior?: { readonly whenClosed?: "closed" | "fail" },
        ): Effect.Effect<EventSource<VoiceServerUpdate>, unknown>
        open(
            event: "voiceJoinQueued",
            options?: undefined,
            behavior?: { readonly whenClosed?: "closed" | "fail" },
        ): Effect.Effect<EventSource<VoiceJoinQueued>, unknown>
        open(
            event: "gatewayError",
            options?: undefined,
            behavior?: { readonly whenClosed?: "closed" | "fail" },
        ): Effect.Effect<EventSource<GatewayErrorEvent>, unknown>
    }
}

/** Minimal client capabilities required for cached voice state and RTC region reads */
export interface VoiceReadHost {
    readonly state: {
        readonly closingOrClosed: () => boolean
    }
    readonly voiceStates?: VoiceStateCache | undefined
    readonly getRtcRegions?: (() => Effect.Effect<readonly RtcRegion[]>) | undefined
}

const emptyVoiceStates: readonly VoiceState[] = Object.freeze([])
const emptyGuildVoiceStates: readonly GuildVoiceState[] = Object.freeze([])
const emptyRtcRegions: readonly RtcRegion[] = Object.freeze([])
const maxStaleVoiceJoins = 64

function subscribeTargetShard(
    state: VoiceJoinWaitHost["state"],
    shardId: number,
    guildId: string | null,
    listener: (next: ConnectionState) => void,
): () => void {
    return state.subscribeShard
        ? state.subscribeShard(shardId, listener)
        : state.subscribeGateway(guildId ?? undefined, listener)
}

interface StaleVoiceJoin {
    readonly guildId: string | null
    readonly channelId: string
    readonly absorbGrant: boolean
}

interface ShardVoiceState {
    readonly semaphore: Semaphore.Semaphore
    readonly staleJoins: StaleVoiceJoin[]
    readonly absorbedGrants: WeakSet<VoiceServerUpdate>
    readonly absorbedQueued: WeakSet<VoiceJoinQueued>
    unsubscribeWatcher?: (() => void) | undefined
}

const shardVoiceStates = new WeakMap<VoiceJoinWaitHost["state"], Map<number, ShardVoiceState>>()

function shardVoiceState(state: VoiceJoinWaitHost["state"], shardId: number): ShardVoiceState {
    let byShard = shardVoiceStates.get(state)
    if (!byShard) {
        byShard = new Map()
        shardVoiceStates.set(state, byShard)
    }
    let shardVoice = byShard.get(shardId)
    if (!shardVoice) {
        shardVoice = {
            semaphore: Semaphore.makeUnsafe(1),
            staleJoins: [],
            absorbedGrants: new WeakSet(),
            absorbedQueued: new WeakSet(),
        }
        byShard.set(shardId, shardVoice)
    }
    return shardVoice
}

function detachPassiveWatcher(shardVoice: ShardVoiceState): void {
    const unsubscribe = shardVoice.unsubscribeWatcher
    if (unsubscribe === undefined) return
    shardVoice.unsubscribeWatcher = undefined
    unsubscribe()
}

function recordStaleJoin(
    shardVoice: ShardVoiceState,
    guildId: string | null,
    channelId: string,
    absorbGrant = true,
): void {
    while (shardVoice.staleJoins.length >= maxStaleVoiceJoins) shardVoice.staleJoins.shift()
    shardVoice.staleJoins.push({ guildId, channelId, absorbGrant })
}

function takeMatchingStaleJoin(
    shardVoice: ShardVoiceState,
    guildId: string | null,
    channelId: string,
): StaleVoiceJoin | undefined {
    const index = shardVoice.staleJoins.findIndex((entry) => entry.guildId === guildId && entry.channelId === channelId)
    if (index === -1) return undefined
    return shardVoice.staleJoins.splice(index, 1)[0]
}

function absorbStaleGrant(shardVoice: ShardVoiceState, grant: VoiceServerUpdate): boolean {
    if (shardVoice.absorbedGrants.has(grant)) return true
    const entry = takeMatchingStaleJoin(shardVoice, grant.guildId, grant.channelId)
    if (entry !== undefined) {
        if (shardVoice.staleJoins.length === 0) detachPassiveWatcher(shardVoice)
        if (!entry.absorbGrant) return false
        shardVoice.absorbedGrants.add(grant)
        return true
    }
    return false
}

function absorbStaleQueued(shardVoice: ShardVoiceState, event: VoiceJoinQueued): boolean {
    if (shardVoice.absorbedQueued.has(event)) return true
    const entry = takeMatchingStaleJoin(shardVoice, event.guildId, event.channelId)
    if (entry !== undefined) {
        if (shardVoice.staleJoins.length === 0) detachPassiveWatcher(shardVoice)
        if (!entry.absorbGrant) return false
        shardVoice.absorbedQueued.add(event)
        return true
    }
    return false
}

function consumeStaleJoin(shardVoice: ShardVoiceState): boolean {
    if (shardVoice.staleJoins.length === 0) return false
    shardVoice.staleJoins.shift()
    return true
}

function attachPassiveWatcher(
    host: VoiceJoinWaitHost,
    shardId: number,
    shardVoice: ShardVoiceState,
): Effect.Effect<void> {
    return Effect.suspend(() => {
        if (shardVoice.unsubscribeWatcher !== undefined || shardVoice.staleJoins.length === 0) return Effect.void
        if (host.state.closingOrClosed()) {
            shardVoice.staleJoins.length = 0
            return Effect.void
        }
        const activeShard = host.state.shards.get(shardId)
        if (!activeShard || activeShard.state !== "Connected") {
            shardVoice.staleJoins.length = 0
            return Effect.void
        }
        const anchorGuildId = shardVoice.staleJoins[0]!.guildId
        return Effect.gen(function* () {
            const grantExit = yield* Effect.exit(
                host.events.open("voiceServerUpdate", undefined, { whenClosed: "fail" }),
            )
            if (Exit.isFailure(grantExit)) {
                shardVoice.staleJoins.length = 0
                return
            }
            const grantSource = grantExit.value
            const queuedExit = yield* Effect.exit(
                host.events.open("voiceJoinQueued", undefined, { whenClosed: "fail" }),
            )
            if (Exit.isFailure(queuedExit)) {
                grantSource.stop()
                shardVoice.staleJoins.length = 0
                return
            }
            const queuedSource = queuedExit.value
            const errorExit = yield* Effect.exit(host.events.open("gatewayError", undefined, { whenClosed: "fail" }))
            if (Exit.isFailure(errorExit)) {
                grantSource.stop()
                queuedSource.stop()
                shardVoice.staleJoins.length = 0
                return
            }
            const errorSource = errorExit.value

            let stopped = false
            let unsubscribeState: (() => void) | undefined
            const stop = () => {
                if (stopped) return
                stopped = true
                if (shardVoice.unsubscribeWatcher === stop) shardVoice.unsubscribeWatcher = undefined
                grantSource.stop()
                queuedSource.stop()
                errorSource.stop()
                unsubscribeState?.()
                unsubscribeState = undefined
            }

            if (shardVoice.staleJoins.length === 0 || host.state.closingOrClosed()) {
                shardVoice.staleJoins.length = 0
                stop()
                return
            }

            shardVoice.unsubscribeWatcher = stop

            grantSource.onArrival(() => {
                let delivery = grantSource.takeFirst(() => true)
                while (delivery !== undefined) {
                    if (!stopped) {
                        absorbStaleGrant(shardVoice, delivery.message)
                        if (stopped) return
                    }
                    delivery = grantSource.takeFirst(() => true)
                }
            })

            queuedSource.onArrival(() => {
                let delivery = queuedSource.takeFirst(() => true)
                while (delivery !== undefined) {
                    if (!stopped) {
                        absorbStaleQueued(shardVoice, delivery.message)
                        if (stopped) return
                    }
                    delivery = queuedSource.takeFirst(() => true)
                }
            })

            errorSource.onArrival(() => {
                let delivery = errorSource.takeFirst(() => true)
                while (delivery !== undefined) {
                    if (!stopped) {
                        const event = delivery.message
                        if (
                            event.shardId === shardId &&
                            extractVoiceErrorCode(event.d) !== undefined &&
                            consumeStaleJoin(shardVoice) &&
                            shardVoice.staleJoins.length === 0
                        ) {
                            stop()
                            return
                        }
                    }
                    delivery = errorSource.takeFirst(() => true)
                }
            })

            const unsub = subscribeTargetShard(host.state, shardId, anchorGuildId, (next) => {
                if (next !== "Connected") {
                    shardVoice.staleJoins.length = 0
                    stop()
                }
            })
            if (stopped) {
                unsub()
                return
            }
            unsubscribeState = unsub
        })
    })
}

function extractVoiceErrorCode(body: unknown): string | undefined {
    if (!record(body)) return undefined
    const code = body.code
    return typeof code === "string" && (code.startsWith("VOICE_") || code.startsWith("STAGE_")) ? code : undefined
}

/**
 * Send opcode 4 Voice State Update and wait for Fluxer's matching VOICE_SERVER_UPDATE grant or VOICE_* / STAGE_*
 * opcode 12 refusal. Concurrent joins on the same shard serialize on a per-shard permit inside the caller's deadline
 * so an uncorrelated GATEWAY_ERROR never fails another join. Timed-out or interrupted joins that already sent opcode 4
 * are tracked per shard until their late grant, late queued notice, late refusal, shard disconnect or client closure
 * clears them, so a late reply cannot misattribute to a subsequent or queued join. An opcode 12 refusal arriving while
 * an earlier stale join is unresolved is deferred until a matching grant, VOICE_JOIN_QUEUED or another refusal
 * resolves the active join, and is reported as refused if the wait expires with no further reply. Receiving
 * VOICE_JOIN_QUEUED resolves the queued opcode 4 without recording a stale join and releases the shard permit
 * immediately so a retry or another join on the same shard is not blocked while waiting. Listeners for
 * voiceServerUpdate, voiceJoinQueued, gatewayError and shard state are opened inside Effect.scoped BEFORE sending
 * opcode 4 so no response can be missed and every listener is torn down once no active join or stale entry remains
 */
export function joinVoiceAndWait(
    host: VoiceJoinWaitHost,
    target: VoiceJoinInput,
    options?: unknown,
    allowSignal = false,
): Effect.Effect<VoiceServerUpdate, VoiceFailure> {
    return suspendMarked((): Effect.Effect<VoiceServerUpdate, VoiceFailure> => {
        if (host.state.closingOrClosed()) return Effect.fail(new ClientClosedError())
        const payload = readCaller(() => validateVoiceJoin(target))
        if (payload instanceof InputValidationFailure)
            return Effect.fail(
                new VoiceError({ operation: "voice.joinAndWait", reason: "input", inputValidation: payload.detail }),
            )
        const guildId = payload.guild_id
        const channelId = payload.channel_id!
        const validatedOptions = readCaller(() => validateVoiceJoinWaitOptions(options, allowSignal))
        if (validatedOptions instanceof InputValidationFailure)
            return Effect.fail(
                new VoiceError({
                    operation: "voice.joinAndWait",
                    reason: "input",
                    guildId,
                    inputValidation: validatedOptions.detail,
                }),
            )
        if (host.state.plan === undefined)
            return Effect.fail(new VoiceError({ operation: "voice.joinAndWait", reason: "notReady", guildId }))
        const shardId = guildId === null ? 0 : guildShardId(guildId, host.state.plan.totalShards)
        const shard = host.state.shards.get(shardId)
        if (!shard)
            return Effect.fail(new VoiceError({ operation: "voice.joinAndWait", reason: "notOwned", guildId, shardId }))
        if (shard.state !== "Connected" || shard.submit === undefined)
            return Effect.fail(new VoiceError({ operation: "voice.joinAndWait", reason: "notReady", guildId, shardId }))
        const shardVoice = shardVoiceState(host.state, shardId)

        return Effect.scoped(
            Effect.gen(function* () {
                let sent = false
                let resolvedByGateway = false
                let queuedByGateway = false
                let holdsPermit = false
                let deferredRefusalCode: string | undefined
                let deferredRefusalReported = false
                const permitScope = yield* Scope.make()
                let permitHandoff: Deferred.Deferred<void> | undefined
                let stopQueuedAuxSources: (() => void) | undefined
                const queuedSignal = Deferred.makeUnsafe<void>()
                const deadlineDeferred = Deferred.makeUnsafe<never, VoiceFailure>()

                const handoffShardPermit = (): Effect.Effect<void> =>
                    Effect.uninterruptible(
                        Effect.suspend(() => {
                            if (permitHandoff !== undefined) return Deferred.await(permitHandoff)
                            if (!holdsPermit) return Scope.close(permitScope, Exit.void)
                            const done = Deferred.makeUnsafe<void>()
                            permitHandoff = done
                            const currentShard = host.state.shards.get(shardId)
                            let handoff: Effect.Effect<void>
                            if (host.state.closingOrClosed() || currentShard?.state !== "Connected") {
                                shardVoice.staleJoins.length = 0
                                handoff = Effect.void
                            } else {
                                if (sent && !resolvedByGateway && !queuedByGateway)
                                    recordStaleJoin(shardVoice, guildId, channelId, !deferredRefusalReported)
                                handoff =
                                    shardVoice.staleJoins.length > 0
                                        ? attachPassiveWatcher(host, shardId, shardVoice)
                                        : Effect.void
                            }
                            return handoff.pipe(
                                Effect.ensuring(
                                    Effect.sync(() => {
                                        holdsPermit = false
                                        if (queuedByGateway) stopQueuedAuxSources?.()
                                    }).pipe(
                                        Effect.ensuring(
                                            Scope.close(permitScope, Exit.void).pipe(
                                                Effect.ensuring(
                                                    Effect.sync(() => Deferred.doneUnsafe(done, Effect.void)),
                                                ),
                                            ),
                                        ),
                                    ),
                                ),
                            )
                        }),
                    )

                // Acquire the per-shard permit into a dedicated child scope and keep permit handoff on the outer scope
                // so timeout races, cancellation or inner defects always release the permit without losing finalizer defects
                yield* Effect.addFinalizer(() => handoffShardPermit())
                yield* Effect.forkScoped(
                    Effect.sleep(validatedOptions.timeoutMs).pipe(
                        Effect.andThen(
                            Effect.sync(() => {
                                if (deferredRefusalCode !== undefined && !resolvedByGateway) {
                                    const code = deferredRefusalCode
                                    deferredRefusalCode = undefined
                                    deferredRefusalReported = true
                                    // Leave resolvedByGateway false so handoffShardPermit records a refusal-only stale
                                    // entry (absorbGrant: false): if the deferred opcode 12 came from the earlier join,
                                    // this join's own late refusal will not fail Join C, while a genuine same-stage
                                    // retry will not discard its own fresh grant or repeat timeouts
                                    Deferred.doneUnsafe(
                                        deadlineDeferred,
                                        Effect.fail(
                                            new VoiceError({
                                                operation: "voice.joinAndWait",
                                                reason: "refused",
                                                guildId,
                                                shardId,
                                                gatewayErrorCode: code,
                                            }),
                                        ),
                                    )
                                    return
                                }
                                Deferred.doneUnsafe(
                                    deadlineDeferred,
                                    Effect.fail(
                                        new VoiceError({
                                            operation: "voice.joinAndWait",
                                            reason: "timeout",
                                            guildId,
                                            shardId,
                                        }),
                                    ),
                                )
                            }),
                        ),
                    ),
                    { startImmediately: true },
                )

                const work: Effect.Effect<VoiceServerUpdate, VoiceFailure> = Effect.gen(function* () {
                    yield* shardVoice.semaphore.takeScoped(1).pipe(Scope.provide(permitScope))
                    yield* Effect.uninterruptible(
                        Effect.sync(() => {
                            holdsPermit = true
                            detachPassiveWatcher(shardVoice)
                        }),
                    )

                    if (host.state.closingOrClosed()) {
                        shardVoice.staleJoins.length = 0
                        return yield* Effect.fail(new ClientClosedError())
                    }
                    const activeShard = host.state.shards.get(shardId)
                    if (!activeShard) {
                        shardVoice.staleJoins.length = 0
                        return yield* Effect.fail(
                            new VoiceError({
                                operation: "voice.joinAndWait",
                                reason: "notOwned",
                                guildId,
                                shardId,
                            }),
                        )
                    }
                    if (activeShard.state !== "Connected" || activeShard.submit === undefined) {
                        if (activeShard.state !== "Connected") shardVoice.staleJoins.length = 0
                        return yield* Effect.fail(
                            new VoiceError({
                                operation: "voice.joinAndWait",
                                reason: "notReady",
                                guildId,
                                shardId,
                            }),
                        )
                    }
                    const submit = activeShard.submit

                    const acquireSource = <T>(open: Effect.Effect<EventSource<T>, unknown>) =>
                        Effect.acquireRelease(
                            open.pipe(
                                mapFailureCause(keepConvertedFailures, (error): VoiceFailure =>
                                    error instanceof ClientClosedError
                                        ? error
                                        : host.state.closingOrClosed()
                                          ? new ClientClosedError()
                                          : new VoiceError({
                                                operation: "voice.joinAndWait",
                                                reason: "notReady",
                                                guildId,
                                                shardId,
                                                cause: error,
                                            }),
                                ),
                            ),
                            (source) => Effect.sync(() => source.stop()),
                        )

                    return yield* Effect.scoped(
                        Effect.gen(function* () {
                            // Register every listener BEFORE submitting opcode 4 so fast grants, queues, refusals or disconnects cannot race
                            const grantSource = yield* acquireSource(
                                host.events.open("voiceServerUpdate", undefined, { whenClosed: "fail" }),
                            )
                            const queuedSource = yield* acquireSource(
                                host.events.open("voiceJoinQueued", undefined, { whenClosed: "fail" }),
                            )
                            const errorSource = yield* acquireSource(
                                host.events.open("gatewayError", undefined, { whenClosed: "fail" }),
                            )
                            stopQueuedAuxSources = () => {
                                errorSource.stop()
                                queuedSource.stop()
                            }
                            const outcome = Deferred.makeUnsafe<VoiceServerUpdate, VoiceFailure>()
                            const disconnected = Deferred.makeUnsafe<never, VoiceFailure>()

                            yield* Effect.forkScoped(
                                Deferred.await(queuedSignal).pipe(Effect.andThen(handoffShardPermit())),
                                { startImmediately: true },
                            )

                            grantSource.onArrival(() => {
                                let delivery = grantSource.takeFirst(() => true)
                                while (delivery !== undefined) {
                                    const grant = delivery.message
                                    if (absorbStaleGrant(shardVoice, grant)) {
                                        if (queuedByGateway && holdsPermit && shardVoice.staleJoins.length === 0)
                                            stopQueuedAuxSources?.()
                                    } else if (
                                        sent &&
                                        !resolvedByGateway &&
                                        grant.guildId === guildId &&
                                        grant.channelId === channelId
                                    ) {
                                        deferredRefusalCode = undefined
                                        resolvedByGateway = true
                                        Deferred.doneUnsafe(outcome, Effect.succeed(grant))
                                    }
                                    delivery = grantSource.takeFirst(() => true)
                                }
                            })

                            queuedSource.onArrival(() => {
                                let delivery = queuedSource.takeFirst(() => true)
                                while (delivery !== undefined) {
                                    const event = delivery.message
                                    if (absorbStaleQueued(shardVoice, event)) {
                                        if (queuedByGateway && holdsPermit && shardVoice.staleJoins.length === 0)
                                            stopQueuedAuxSources?.()
                                    } else if (
                                        !queuedByGateway &&
                                        sent &&
                                        !resolvedByGateway &&
                                        event.guildId === guildId &&
                                        event.channelId === channelId
                                    ) {
                                        deferredRefusalCode = undefined
                                        queuedByGateway = true
                                        if (shardVoice.staleJoins.length === 0) stopQueuedAuxSources?.()
                                        Deferred.doneUnsafe(queuedSignal, Effect.void)
                                    }
                                    delivery = queuedSource.takeFirst(() => true)
                                }
                            })

                            errorSource.onArrival(() => {
                                let delivery = errorSource.takeFirst(() => true)
                                while (delivery !== undefined) {
                                    const event = delivery.message
                                    if (event.shardId === shardId) {
                                        const code = extractVoiceErrorCode(event.d)
                                        if (code !== undefined) {
                                            if (queuedByGateway) {
                                                if (
                                                    holdsPermit &&
                                                    consumeStaleJoin(shardVoice) &&
                                                    shardVoice.staleJoins.length === 0
                                                )
                                                    stopQueuedAuxSources?.()
                                            } else if (!sent) {
                                                consumeStaleJoin(shardVoice)
                                            } else if (!resolvedByGateway) {
                                                if (consumeStaleJoin(shardVoice)) {
                                                    deferredRefusalCode = code
                                                } else {
                                                    deferredRefusalCode = undefined
                                                    resolvedByGateway = true
                                                    Deferred.doneUnsafe(
                                                        outcome,
                                                        Effect.fail(
                                                            new VoiceError({
                                                                operation: "voice.joinAndWait",
                                                                reason: "refused",
                                                                guildId,
                                                                shardId,
                                                                gatewayErrorCode: code,
                                                            }),
                                                        ),
                                                    )
                                                }
                                            }
                                        }
                                    }
                                    delivery = errorSource.takeFirst(() => true)
                                }
                            })

                            yield* Effect.acquireRelease(
                                Effect.sync(() =>
                                    subscribeTargetShard(host.state, shardId, guildId, (next) => {
                                        if (next === "Closed") {
                                            if (holdsPermit) shardVoice.staleJoins.length = 0
                                            deferredRefusalCode = undefined
                                            resolvedByGateway = true
                                            Deferred.doneUnsafe(disconnected, Effect.fail(new ClientClosedError()))
                                            return
                                        }
                                        if (next !== "Connected") {
                                            if (holdsPermit) shardVoice.staleJoins.length = 0
                                            deferredRefusalCode = undefined
                                            resolvedByGateway = true
                                            Deferred.doneUnsafe(
                                                disconnected,
                                                Effect.fail(
                                                    new VoiceError({
                                                        operation: "voice.joinAndWait",
                                                        reason: sent ? "connectionLost" : "notReady",
                                                        guildId,
                                                        shardId,
                                                    }),
                                                ),
                                            )
                                        }
                                    }),
                                ),
                                (unsubscribe) => Effect.sync(unsubscribe),
                            )

                            yield* submit(
                                Opcode.voiceStateUpdate,
                                payload,
                                () => {
                                    sent = true
                                },
                                false,
                            ).pipe(
                                mapFailureCause(isSubmitFailure, (reason): VoiceFailure => {
                                    if (reason === "busy")
                                        return new VoiceError({
                                            operation: "voice.joinAndWait",
                                            reason: "busy",
                                            guildId,
                                            shardId,
                                        })
                                    return host.state.closingOrClosed()
                                        ? new ClientClosedError()
                                        : new VoiceError({
                                              operation: "voice.joinAndWait",
                                              reason: "notReady",
                                              guildId,
                                              shardId,
                                          })
                                }),
                            )
                            sent = true

                            const waitSourceClosed = <T>(
                                source: Pick<EventSource<T>, "closed">,
                                ignoreWhenQueued = false,
                            ): Effect.Effect<never, VoiceFailure> =>
                                Deferred.await(source.closed).pipe(
                                    mapFailureCause(failures(EventOverflowError), (error): VoiceFailure =>
                                        host.state.closingOrClosed()
                                            ? new ClientClosedError()
                                            : new VoiceError({
                                                  operation: "voice.joinAndWait",
                                                  reason: "connectionLost",
                                                  guildId,
                                                  shardId,
                                                  cause: error,
                                              }),
                                    ),
                                    Effect.flatMap(() => {
                                        if (ignoreWhenQueued && queuedByGateway) return Effect.never
                                        if (holdsPermit) shardVoice.staleJoins.length = 0
                                        deferredRefusalCode = undefined
                                        resolvedByGateway = true
                                        return Effect.fail(new ClientClosedError())
                                    }),
                                )

                            return yield* Effect.raceFirst(
                                Deferred.await(outcome),
                                Effect.raceFirst(
                                    Deferred.await(disconnected),
                                    Effect.raceFirst(
                                        waitSourceClosed(grantSource),
                                        Effect.raceFirst(
                                            waitSourceClosed(queuedSource, true),
                                            waitSourceClosed(errorSource, true),
                                        ),
                                    ),
                                ),
                            )
                        }),
                    )
                })

                let workExit: Exit.Exit<VoiceServerUpdate, VoiceFailure> | undefined
                return yield* Effect.raceFirst(
                    Deferred.await(deadlineDeferred),
                    work.pipe(
                        Effect.onExit((exit) =>
                            Effect.sync(() => {
                                workExit = exit
                            }),
                        ),
                    ),
                ).pipe(
                    Effect.onExit((exit) => {
                        if (!workExit || !Exit.isFailure(workExit) || !Cause.hasDies(workExit.cause)) return Effect.void
                        const missing = workExit.cause.reasons.filter(
                            (reason) => !Exit.isFailure(exit) || !holdsReason(exit.cause, reason),
                        )
                        return missing.length ? Effect.failCause(Cause.fromReasons(missing)) : Effect.void
                    }),
                )
            }),
        )
    })
}

function invalidIdFailure(operation: VoiceOperation, path: string, label: string): VoiceError {
    return new VoiceError({
        operation,
        reason: "input",
        inputValidation: inputValidationFailure(
            path,
            "format",
            `${label} must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly`,
        ).detail,
    })
}

/** Read the frozen RTC regions snapshot observed from the latest READY, never failing */
export function getVoiceRegions(host: VoiceReadHost): Effect.Effect<readonly RtcRegion[]> {
    return host.getRtcRegions ? host.getRtcRegions() : Effect.succeed(emptyRtcRegions)
}

/** Look up one cached voice connection by community ID (or null for private calls) and connection ID */
export function getCachedVoiceState(
    host: VoiceReadHost,
    rawGuildId: string | null,
    rawConnectionId: string,
): Effect.Effect<VoiceState | undefined, VoiceError | ClientClosedError> {
    return Effect.suspend((): Effect.Effect<VoiceState | undefined, VoiceError | ClientClosedError> => {
        const guildId = validateVoiceScopeGuildId(rawGuildId)
        if (guildId instanceof InputValidationFailure)
            return Effect.fail(
                new VoiceError({ operation: "voice.getState", reason: "input", inputValidation: guildId.detail }),
            )
        const connectionId = validateVoiceCacheConnectionId(rawConnectionId)
        if (connectionId instanceof InputValidationFailure)
            return Effect.fail(
                new VoiceError({
                    operation: "voice.getState",
                    reason: "input",
                    guildId,
                    inputValidation: connectionId.detail,
                }),
            )
        if (host.state.closingOrClosed()) return Effect.fail(new ClientClosedError())
        return Effect.succeed(host.voiceStates?.get(guildId, connectionId))
    })
}

/** Look up every cached voice connection in one community, returning an empty frozen list when closed or disabled */
export function getCachedGuildVoiceStates(
    host: VoiceReadHost,
    rawGuildId: string,
): Effect.Effect<readonly GuildVoiceState[], VoiceError> {
    return Effect.suspend((): Effect.Effect<readonly GuildVoiceState[], VoiceError> => {
        const guildId = inputId(rawGuildId)
        if (guildId === undefined) return Effect.fail(invalidIdFailure("voice.getGuildStates", "guildId", "Guild IDs"))
        if (host.state.closingOrClosed() || !host.voiceStates) return Effect.succeed(emptyGuildVoiceStates)
        return Effect.succeed(host.voiceStates.getGuild(guildId))
    })
}

/** Look up every cached voice connection in one voice or private-call channel, returning an empty frozen list when closed or disabled */
export function getCachedChannelVoiceStates(
    host: VoiceReadHost,
    rawGuildId: string | null,
    rawChannelId: string,
): Effect.Effect<readonly VoiceState[], VoiceError> {
    return Effect.suspend((): Effect.Effect<readonly VoiceState[], VoiceError> => {
        const guildId = validateVoiceScopeGuildId(rawGuildId)
        if (guildId instanceof InputValidationFailure)
            return Effect.fail(
                new VoiceError({
                    operation: "voice.getChannelStates",
                    reason: "input",
                    inputValidation: guildId.detail,
                }),
            )
        const channelId = inputId(rawChannelId)
        if (channelId === undefined)
            return Effect.fail(invalidIdFailure("voice.getChannelStates", "channelId", "Channel IDs"))
        if (host.state.closingOrClosed() || !host.voiceStates) return Effect.succeed(emptyVoiceStates)
        return Effect.succeed(host.voiceStates.getChannel(guildId, channelId))
    })
}

/** Look up every cached voice connection for one user in one community or in private calls, returning an empty frozen list when closed or disabled */
export function getCachedUserVoiceStates(
    host: VoiceReadHost,
    rawGuildId: string | null,
    rawUserId: string,
): Effect.Effect<readonly VoiceState[], VoiceError> {
    return Effect.suspend((): Effect.Effect<readonly VoiceState[], VoiceError> => {
        const guildId = validateVoiceScopeGuildId(rawGuildId)
        if (guildId instanceof InputValidationFailure)
            return Effect.fail(
                new VoiceError({
                    operation: "voice.getUserStates",
                    reason: "input",
                    inputValidation: guildId.detail,
                }),
            )
        const userId = inputId(rawUserId)
        if (userId === undefined) return Effect.fail(invalidIdFailure("voice.getUserStates", "userId", "User IDs"))
        if (host.state.closingOrClosed() || !host.voiceStates) return Effect.succeed(emptyVoiceStates)
        return Effect.succeed(host.voiceStates.getUser(guildId, userId))
    })
}
