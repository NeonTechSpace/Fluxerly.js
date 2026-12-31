/**
 * Engine-agnostic voice signaling workflows: Correlated voice.joinAndWait and cached voice-state / region readers.
 * Invariant: The joinVoiceAndWait workflow serializes concurrent joins per shard so uncorrelated GATEWAY_ERROR
 * refusals never cross-fail another join. The shard's VoiceLedger holds every join whose answer is still open: Those of
 * this workflow, also after they timed out or were interrupted, and joins and channel moves sent by voice.join and
 * voice.updateState. It tells a waiting call when Fluxer surely answered it. A refusal that stays unclear is reported at
 * the deadline, or once Fluxer no longer answers the other joins. A grant owed to an ended call to the same channel is
 * returned when no second one follows it. VOICE_JOIN_QUEUED answers the queued opcode 4 and releases the shard permit,
 * and the same join is sent again under a new permit after the wait Fluxer asked for.
 * Listeners are registered before sending opcode 4, by plain joins as well, and torn down once no join is open or the
 * shard disconnects. They are internal to the EventBus, so they never hide a refusal that no caller receives from the log.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Random from "effect/Random"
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
import { nowMs } from "./clock.js"
import { inputId, record } from "./decode/primitives.js"
import {
    validateVoiceCacheConnectionId,
    validateVoiceJoin,
    validateVoiceJoinWaitOptions,
    validateVoiceScopeGuildId,
    type GatewayVoiceStateUpdate,
} from "./decode/voice.js"
import { readCaller, suspendMarked } from "./defects.js"
import { failures, holdsReason, keepConvertedFailures, mapFailureCause } from "./effect-failures.js"
import type { EventSource } from "./events.js"
import { isSubmitFailure, type SubmitFailure } from "./gateway/commands.js"
import { Opcode } from "./protocol/gateway.js"
import { guildShardId } from "./sharding.js"
import type { VoiceStateCache } from "./voice-cache.js"
import { openVoiceJoinMs, VoiceLedger, type VoiceJoin } from "./voice-ledger.js"

type ShardSubmit = (
    op: number,
    d: unknown,
    sent?: () => void,
    logApplication?: boolean,
) => Effect.Effect<void, SubmitFailure>

/** Minimal client capabilities required to execute voice.joinAndWait */
export interface VoiceJoinWaitHost {
    readonly state: {
        readonly closingOrClosed: () => boolean
        readonly plan: { readonly totalShards: number } | undefined
        readonly shards: ReadonlyMap<
            number,
            {
                readonly state: ConnectionState
                readonly submit: ShardSubmit | undefined
                /** Number of the gateway session, which a Resume keeps */
                readonly sessionEpoch?: number | undefined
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
            behavior?: { readonly whenClosed?: "closed" | "fail"; readonly internal?: boolean },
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
/** Most voice connections whose channel one shard remembers */
const maxKnownConnections = 1_000
/** How long a grant kept for an ended call to the same channel waits for the waiting call's own. Fluxer answers two open
 * joins to one channel shortly after each other, or only once while it still holds the first, as for a stage join in line
 * (enqueue in fluxer_gateway/src/fluxer_gateway/voice/stage/join.gleam at 6aa78b49)
 */
const keptGrantMs = 3_000
/** Most random delay added to the wait of VOICE_JOIN_QUEUED, as Fluxer's gateway documentation asks. The place in line
 * is kept for 30 seconds past that wait (ticket_grace_ms in voice/stage/join.gleam at 6aa78b49)
 */
const queuedJoinJitterMs = 250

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

interface ShardVoiceState {
    readonly semaphore: Semaphore.Semaphore
    readonly ledger: VoiceLedger
    /** Channel of each voice connection granted on this shard, by connection ID */
    readonly connections: Map<string, string>
    /** Joins of voice.join and voice.updateState being sent right now, whose answers need a listener */
    sending: number
    /** The gateway session the joins were sent in */
    session?: number | undefined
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
            ledger: new VoiceLedger(),
            connections: new Map(),
            sending: 0,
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

const idle = (shardVoice: ShardVoiceState): boolean => shardVoice.ledger.empty && shardVoice.sending === 0

/** Detach the passive watcher once no answer is due on the shard */
function detachWhenIdle(shardVoice: ShardVoiceState): void {
    if (idle(shardVoice)) detachPassiveWatcher(shardVoice)
}

/**
 * Forget the joins of an earlier gateway session, whose answers can no longer arrive. A resumed session still sends them
 * (send_error in fluxer_gateway/src/fluxer_gateway/session/state.gleam at 6aa78b49)
 */
function enterSession(shardVoice: ShardVoiceState, session: number | undefined): void {
    if (shardVoice.session === session) return
    shardVoice.session = session
    shardVoice.ledger.clear()
}

/**
 * Whether this is the notice that a connection's server on Fluxer's new voice system is gone, which answers no join
 * (lost_server_update in fluxer_gateway/src/fluxer_gateway/voice/engine.gleam:429-443 at 9309afd1)
 */
const isServerGone = (grant: VoiceServerUpdate): boolean => grant.fluxerVoice && grant.endpoint === null

function rememberConnection(shardVoice: ShardVoiceState, grant: VoiceServerUpdate): void {
    shardVoice.connections.delete(grant.connectionId)
    if (shardVoice.connections.size >= maxKnownConnections)
        shardVoice.connections.delete(shardVoice.connections.keys().next().value!)
    shardVoice.connections.set(grant.connectionId, grant.channelId)
}

/**
 * Whether a joinVoiceAndWait call reports this Gateway Error frame, whichever join it refuses. No caller receives the
 * refusal of voice.join, voice.updateState or a call that already ended, so the log has to show every refusal that can be
 * theirs. Read it before the frame is delivered, because the delivery changes the ledger
 */
export function reportsVoiceRefusal(
    state: VoiceJoinWaitHost["state"],
    shardId: number,
    body: unknown,
    now: number,
): boolean {
    if (extractVoiceErrorCode(body) === undefined) return false
    return shardVoiceStates.get(state)?.get(shardId)?.ledger.everyRefusalReported(now) === true
}

/**
 * Send opcode 4 for voice.join, voice.updateState or a leave without waiting for a reply. A join or channel move
 * enters the shard's ledger, so its refusal never fails a joinVoiceAndWait call that waits at the same time. An update
 * that keeps the channel of a known connection gets no grant and enters only with its camera on, which Fluxer can
 * refuse. An unknown connection counts as moving
 */
export function submitVoiceState(
    host: VoiceJoinWaitHost,
    shardId: number,
    submit: ShardSubmit,
    payload: GatewayVoiceStateUpdate,
): Effect.Effect<void, SubmitFailure> {
    const { guild_id: guildId, channel_id: channelId, connection_id: connectionId } = payload
    if (channelId === null) return submit(Opcode.voiceStateUpdate, payload, undefined, false)
    return Clock.clockWith((clock) => {
        const shardVoice = shardVoiceState(host.state, shardId)
        const sent = () => {
            if (connectionId !== undefined) {
                if (shardVoice.connections.get(connectionId) === channelId && payload.self_video !== true) return
            }
            const sentAt = nowMs(clock)
            enterSession(shardVoice, host.state.shards.get(shardId)?.sessionEpoch)
            shardVoice.ledger.expire(sentAt)
            shardVoice.ledger.add({ guildId, channelId, sentAt, settled: undefined })
        }
        return Effect.acquireUseRelease(
            // The listeners open before the send, so no reply can be missed. A join holding the permit listens by
            // itself and hands the ledger over when it ends
            Effect.suspend(() => {
                shardVoice.sending++
                return shardVoice.semaphore.withPermitsIfAvailable(1)(
                    attachPassiveWatcher(host, shardId, guildId, shardVoice),
                )
            }),
            () => submit(Opcode.voiceStateUpdate, payload, sent, false),
            () =>
                Effect.sync(() => {
                    shardVoice.sending--
                    detachWhenIdle(shardVoice)
                }),
        )
    })
}

function attachPassiveWatcher(
    host: VoiceJoinWaitHost,
    shardId: number,
    guildId: string | null,
    shardVoice: ShardVoiceState,
): Effect.Effect<void> {
    const { ledger } = shardVoice
    return Effect.suspend(() => {
        if (shardVoice.unsubscribeWatcher !== undefined || idle(shardVoice)) return Effect.void
        if (host.state.closingOrClosed()) {
            ledger.clear()
            return Effect.void
        }
        // After a Resume, the next join opens the listeners again and finds the joins that Fluxer still answers
        if (host.state.shards.get(shardId)?.state !== "Connected") return Effect.void
        return Effect.gen(function* () {
            const clock = yield* Clock.Clock
            const grantExit = yield* Effect.exit(
                host.events.open("voiceServerUpdate", undefined, { whenClosed: "fail" }),
            )
            if (Exit.isFailure(grantExit)) {
                ledger.clear()
                return
            }
            const grantSource = grantExit.value
            const queuedExit = yield* Effect.exit(
                host.events.open("voiceJoinQueued", undefined, { whenClosed: "fail" }),
            )
            if (Exit.isFailure(queuedExit)) {
                grantSource.stop()
                ledger.clear()
                return
            }
            const queuedSource = queuedExit.value
            const errorExit = yield* Effect.exit(
                host.events.open("gatewayError", undefined, { whenClosed: "fail", internal: true }),
            )
            if (Exit.isFailure(errorExit)) {
                grantSource.stop()
                queuedSource.stop()
                ledger.clear()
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

            if (idle(shardVoice) || host.state.closingOrClosed()) {
                ledger.clear()
                stop()
                return
            }

            shardVoice.unsubscribeWatcher = stop

            grantSource.onArrival(() => {
                let delivery = grantSource.takeFirst(() => true)
                while (delivery !== undefined) {
                    if (!isServerGone(delivery.message)) {
                        rememberConnection(shardVoice, delivery.message)
                        ledger.expire(nowMs(clock))
                        ledger.answer(delivery.message)
                        detachWhenIdle(shardVoice)
                        if (stopped) return
                    }
                    delivery = grantSource.takeFirst(() => true)
                }
            })

            queuedSource.onArrival(() => {
                let delivery = queuedSource.takeFirst(() => true)
                while (delivery !== undefined) {
                    ledger.expire(nowMs(clock))
                    ledger.answer(delivery.message)
                    detachWhenIdle(shardVoice)
                    if (stopped) return
                    delivery = queuedSource.takeFirst(() => true)
                }
            })

            errorSource.onArrival(() => {
                let delivery = errorSource.takeFirst(() => true)
                while (delivery !== undefined) {
                    const event = delivery.message
                    const code = event.shardId === shardId ? extractVoiceErrorCode(event.d) : undefined
                    if (code !== undefined) {
                        ledger.expire(nowMs(clock))
                        ledger.refuse(event, code)
                        detachWhenIdle(shardVoice)
                        if (stopped) return
                    }
                    delivery = errorSource.takeFirst(() => true)
                }
            })

            const unsub = subscribeTargetShard(host.state, shardId, guildId, (next) => {
                if (next !== "Connected") stop()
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
 * so an uncorrelated GATEWAY_ERROR never fails another join. The shard's ledger matches every answer with the open joins
 * of this and earlier calls, voice.join and voice.updateState. A refusal that could belong to another open join waits
 * until the ledger has proved whose it is, which takes at most openVoiceJoinMs, and is reported as refused if the
 * deadline comes first. VOICE_JOIN_QUEUED answers the sent opcode 4 without seating the bot, so it releases the shard
 * permit, waits retryAfterMs plus a random delay and sends the same join again under a new permit. A grant for the
 * channel that arrives meanwhile still ends the wait. Listeners for voiceServerUpdate and shard state stay open from
 * before the first opcode 4 until the wait ends, and those for voiceJoinQueued and gatewayError live as long as each
 * permit, so no response can be missed and every listener is torn down once no join is open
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
        const fail = (
            reason: "refused" | "timeout" | "connectionLost" | "notOwned" | "notReady" | "busy",
            detail: { readonly gatewayErrorCode?: string; readonly cause?: unknown } = {},
        ) => new VoiceError({ operation: "voice.joinAndWait", reason, guildId, shardId, ...detail })

        return Effect.scoped(
            Effect.gen(function* () {
                const clock = yield* Clock.Clock
                /** Whether any opcode 4 of this call was sent */
                let sent = false
                /** The last opcode 4 of this call while Fluxer has not answered it */
                let open: VoiceJoin | undefined
                /** Whether a grant, a refusal or a lost connection ended the wait */
                let resolved = false
                let holdsPermit = false
                /** The last grant for this channel that was owed to an ended call */
                let keptGrant: VoiceServerUpdate | undefined
                const grantKept = Deferred.makeUnsafe<void>()
                /** Whether the call ended with a kept grant or an unclear refusal, so its own answer can still come */
                let endedOnGuess = false
                let permitScope: Scope.Closeable | undefined
                let permitHandoff: Deferred.Deferred<void> | undefined
                const { ledger } = shardVoice
                const outcome = Deferred.makeUnsafe<VoiceServerUpdate, VoiceFailure>()
                const deadlineDeferred = Deferred.makeUnsafe<VoiceServerUpdate, VoiceFailure>()

                const ofThisChannel = (event: VoiceServerUpdate | VoiceJoinQueued): boolean =>
                    event.guildId === guildId && event.channelId === channelId
                /** Stop waiting for the answer to the last opcode 4 */
                const endJoin = () => {
                    if (open !== undefined) ledger.end(open, false)
                    open = undefined
                }
                const takeGrant = (grant: VoiceServerUpdate) => {
                    endJoin()
                    resolved = true
                    Deferred.doneUnsafe(outcome, Effect.succeed(grant))
                }

                const handoffShardPermit = (): Effect.Effect<void> =>
                    Effect.uninterruptible(
                        Effect.suspend(() => {
                            if (permitHandoff !== undefined) return Deferred.await(permitHandoff)
                            const scope = permitScope
                            if (scope === undefined) return Effect.void
                            if (!holdsPermit) return Scope.close(scope, Exit.void)
                            const done = Deferred.makeUnsafe<void>()
                            permitHandoff = done
                            if (host.state.closingOrClosed()) ledger.clear()
                            else if (open !== undefined) ledger.end(open, !endedOnGuess)
                            open = undefined
                            ledger.expire(nowMs(clock))
                            return attachPassiveWatcher(host, shardId, guildId, shardVoice).pipe(
                                Effect.ensuring(
                                    Effect.sync(() => {
                                        holdsPermit = false
                                    }).pipe(
                                        Effect.ensuring(
                                            Scope.close(scope, Exit.void).pipe(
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
                                const possible = open === undefined ? undefined : ledger.possibleRefusal(open)
                                if (keptGrant !== undefined && !resolved) {
                                    endedOnGuess = true
                                    Deferred.doneUnsafe(deadlineDeferred, Effect.succeed(keptGrant))
                                } else if (possible !== undefined) {
                                    endedOnGuess = true
                                    Deferred.doneUnsafe(
                                        deadlineDeferred,
                                        Effect.fail(fail("refused", { gatewayErrorCode: possible })),
                                    )
                                } else Deferred.doneUnsafe(deadlineDeferred, Effect.fail(fail("timeout")))
                            }),
                        ),
                    ),
                    { startImmediately: true },
                )

                const takeShardPermit = Effect.gen(function* () {
                    const scope = yield* Scope.make()
                    permitScope = scope
                    permitHandoff = undefined
                    yield* shardVoice.semaphore.takeScoped(1).pipe(Scope.provide(scope))
                    yield* Effect.uninterruptible(
                        Effect.sync(() => {
                            holdsPermit = true
                            detachPassiveWatcher(shardVoice)
                        }),
                    )
                    if (host.state.closingOrClosed()) {
                        ledger.clear()
                        return yield* Effect.fail(new ClientClosedError())
                    }
                    const activeShard = host.state.shards.get(shardId)
                    if (!activeShard) {
                        ledger.clear()
                        return yield* Effect.fail(fail("notOwned"))
                    }
                    if (activeShard.state !== "Connected" || activeShard.submit === undefined) {
                        return yield* Effect.fail(fail("notReady"))
                    }
                    enterSession(shardVoice, activeShard.sessionEpoch)
                    return { scope, submit: activeShard.submit }
                })

                const acquireSource = <T>(open: Effect.Effect<EventSource<T>, unknown>) =>
                    Effect.acquireRelease(
                        open.pipe(
                            mapFailureCause(keepConvertedFailures, (error): VoiceFailure =>
                                error instanceof ClientClosedError
                                    ? error
                                    : host.state.closingOrClosed()
                                      ? new ClientClosedError()
                                      : fail("notReady", { cause: error }),
                            ),
                        ),
                        (source) => Effect.sync(() => source.stop()),
                    )

                const waitSourceClosed = <T>(
                    source: Pick<EventSource<T>, "closed">,
                ): Effect.Effect<never, VoiceFailure> =>
                    Deferred.await(source.closed).pipe(
                        mapFailureCause(failures(EventOverflowError), (error): VoiceFailure =>
                            host.state.closingOrClosed()
                                ? new ClientClosedError()
                                : fail("connectionLost", { cause: error }),
                        ),
                        Effect.flatMap(() => {
                            if (holdsPermit) ledger.clear()
                            resolved = true
                            return Effect.fail(new ClientClosedError())
                        }),
                    )

                const work: Effect.Effect<VoiceServerUpdate, VoiceFailure> = Effect.gen(function* () {
                    let permit = yield* takeShardPermit

                    return yield* Effect.scoped(
                        Effect.gen(function* () {
                            const disconnected = Deferred.makeUnsafe<never, VoiceFailure>()

                            /**
                             * Send opcode 4 once and wait for its queued notice. A grant or refusal completes outcome.
                             * Both sources close with the permit, so this join sees every reply until the ledger moves on
                             */
                            const sendJoin = Effect.gen(function* () {
                                // Register every listener BEFORE submitting opcode 4 so fast grants, queues, refusals or disconnects cannot race
                                const queuedSource = yield* acquireSource(
                                    host.events.open("voiceJoinQueued", undefined, { whenClosed: "fail" }),
                                ).pipe(Scope.provide(permit.scope))
                                const errorSource = yield* acquireSource(
                                    host.events.open("gatewayError", undefined, { whenClosed: "fail", internal: true }),
                                ).pipe(Scope.provide(permit.scope))
                                const queued = Deferred.makeUnsafe<VoiceJoinQueued>()
                                const takeNotice = (event: VoiceJoinQueued) => {
                                    endJoin()
                                    Deferred.doneUnsafe(queued, Effect.succeed(event))
                                }

                                queuedSource.onArrival(() => {
                                    let delivery = queuedSource.takeFirst(() => true)
                                    while (delivery !== undefined) {
                                        const event = delivery.message
                                        ledger.expire(nowMs(clock))
                                        ledger.answer(event)
                                        // The notice of an earlier call to the channel asks for the same retry
                                        if (open !== undefined && ofThisChannel(event)) takeNotice(event)
                                        delivery = queuedSource.takeFirst(() => true)
                                    }
                                })

                                errorSource.onArrival(() => {
                                    let delivery = errorSource.takeFirst(() => true)
                                    while (delivery !== undefined) {
                                        const event = delivery.message
                                        const code =
                                            event.shardId === shardId ? extractVoiceErrorCode(event.d) : undefined
                                        if (code !== undefined) {
                                            ledger.expire(nowMs(clock))
                                            ledger.refuse(event, code)
                                        }
                                        delivery = errorSource.takeFirst(() => true)
                                    }
                                })

                                yield* permit
                                    .submit(
                                        Opcode.voiceStateUpdate,
                                        payload,
                                        () => {
                                            sent = true
                                            open = ledger.add({
                                                guildId,
                                                channelId,
                                                sentAt: nowMs(clock),
                                                settled: (answer) => {
                                                    if (typeof answer !== "string") {
                                                        if ("connectionId" in answer) takeGrant(answer)
                                                        else takeNotice(answer)
                                                        return
                                                    }
                                                    endJoin()
                                                    resolved = true
                                                    Deferred.doneUnsafe(
                                                        outcome,
                                                        Effect.fail(fail("refused", { gatewayErrorCode: answer })),
                                                    )
                                                },
                                            })
                                        },
                                        false,
                                    )
                                    .pipe(
                                        mapFailureCause(isSubmitFailure, (reason): VoiceFailure =>
                                            reason === "busy"
                                                ? fail("busy")
                                                : host.state.closingOrClosed()
                                                  ? new ClientClosedError()
                                                  : fail("notReady"),
                                        ),
                                    )
                                return yield* Effect.raceFirst(
                                    Deferred.await(queued),
                                    Effect.raceFirst(waitSourceClosed(queuedSource), waitSourceClosed(errorSource)),
                                )
                            })

                            const sendUntilResolved: Effect.Effect<never, VoiceFailure> = Effect.gen(function* () {
                                for (;;) {
                                    const { retryAfterMs } = yield* sendJoin
                                    yield* handoffShardPermit()
                                    yield* Effect.sleep(
                                        retryAfterMs + Math.ceil((yield* Random.next) * queuedJoinJitterMs),
                                    )
                                    permit = yield* takeShardPermit
                                }
                            })

                            const grantSource = yield* acquireSource(
                                host.events.open("voiceServerUpdate", undefined, { whenClosed: "fail" }),
                            )
                            grantSource.onArrival(() => {
                                for (;;) {
                                    const delivery = grantSource.takeFirst(() => true)
                                    if (delivery === undefined) return
                                    const grant = delivery.message
                                    if (isServerGone(grant)) continue
                                    rememberConnection(shardVoice, grant)
                                    ledger.expire(nowMs(clock))
                                    const owedToEndedCall = ledger.answer(grant)
                                    // A grant also counts while this call waits to send its join again
                                    if (sent && !resolved && ofThisChannel(grant)) {
                                        if (owedToEndedCall) {
                                            keptGrant = grant
                                            Deferred.doneUnsafe(grantKept, Effect.void)
                                        } else takeGrant(grant)
                                    }
                                }
                            })

                            yield* Effect.acquireRelease(
                                Effect.sync(() =>
                                    subscribeTargetShard(host.state, shardId, guildId, (next) => {
                                        if (next === "Connected") return
                                        resolved = true
                                        Deferred.doneUnsafe(
                                            disconnected,
                                            Effect.fail(
                                                next === "Closed"
                                                    ? new ClientClosedError()
                                                    : fail(sent ? "connectionLost" : "notReady"),
                                            ),
                                        )
                                    }),
                                ),
                                (unsubscribe) => Effect.sync(unsubscribe),
                            )

                            // Fluxer sent a grant for the channel and no second one, so it answered both joins at once
                            const returnKeptGrant = Deferred.await(grantKept).pipe(
                                Effect.andThen(Effect.sleep(keptGrantMs)),
                                Effect.andThen(
                                    Effect.suspend(() => {
                                        endedOnGuess = true
                                        resolved = true
                                        return Effect.succeed(keptGrant!)
                                    }),
                                ),
                            )
                            // An expiring join can make an unclear refusal clear without another event
                            const expireJoins = Effect.gen(function* () {
                                for (;;) {
                                    const now = nowMs(clock)
                                    ledger.expire(now)
                                    detachWhenIdle(shardVoice)
                                    // Rounded up, so the clock is past the expiry when the loop looks again
                                    yield* Effect.sleep(
                                        Math.max(1, Math.ceil((ledger.nextExpiry(now) ?? now + openVoiceJoinMs) - now)),
                                    )
                                }
                            })
                            return yield* Effect.raceAllFirst([
                                Deferred.await(outcome),
                                Deferred.await(disconnected),
                                waitSourceClosed(grantSource),
                                sendUntilResolved,
                                returnKeptGrant,
                                expireJoins,
                            ])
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
