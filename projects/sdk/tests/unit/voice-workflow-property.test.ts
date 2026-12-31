/*
 * Seeded state-machine and property fuzz tests for joinVoiceAndWait.
 * Uses pure Effect TestClock, an in-memory multi-shard VoiceJoinWaitHost and a real EventBus with zero host timers,
 * mocks or global mutations, verifying permit conservation, stale-grant absorption, deferred-refusal expiry
 * (absorbGrant: false), immediate VOICE_JOIN_QUEUED permit release and resends, plain joins sent at the same time,
 * typed failures and zero listener leaks.
 *
 * FLUXERLY_MODEL_SEED / FLUXERLY_FUZZ_SEED sets the unsigned 32-bit base seed, default 1.
 * FLUXERLY_FUZZ_ITERATIONS scales trial counts in verify:deep while keeping unit runs fast when unset
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Random from "effect/Random"
import { TestClock } from "effect/testing"
import { describe, expect, test } from "vitest"
import type { ConnectionState } from "#sdk/client"
import { ClientClosedError } from "#sdk/errors"
import type { VoiceJoinQueued } from "#sdk/stages"
import { VoiceError, type VoiceFailure, type VoiceServerUpdate } from "#sdk/voice"
import { EventBus } from "../../src/internal/events.js"
import type { SubmitFailure } from "../../src/internal/gateway/commands.js"
import { Opcode } from "../../src/internal/protocol/gateway.js"
import { guildShardId } from "../../src/internal/sharding.js"
import { openVoiceJoinMs } from "../../src/internal/voice-ledger.js"
import { joinVoiceAndWait, submitVoiceState, type VoiceJoinWaitHost } from "../../src/internal/voice-workflow.js"

const baseSeed = Number(process.env.FLUXERLY_MODEL_SEED ?? process.env.FLUXERLY_FUZZ_SEED ?? 1) >>> 0

function fuzzIterations(fallback: number, cap: number): number {
    const raw = process.env.FLUXERLY_FUZZ_ITERATIONS
    if (raw === undefined || raw === "") return fallback
    const parsed = Number(raw)
    if (!Number.isSafeInteger(parsed) || parsed < 1)
        throw new Error("FLUXERLY_FUZZ_ITERATIONS must be a positive integer")
    return Math.min(parsed, cap)
}

const stateMachineTrials = fuzzIterations(15, 300)
const targetedPropertyTrials = fuzzIterations(15, 400)

/** Deterministic Mulberry32 PRNG */
function prng(seed: number) {
    let state = seed >>> 0
    const next = () => {
        state = (state + 0x6d2b79f5) >>> 0
        let value = state
        value = Math.imul(value ^ (value >>> 15), value | 1)
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
        return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296
    }
    const below = (count: number) => Math.floor(next() * count)
    return {
        next,
        below,
        chance: (probability: number) => next() < probability,
        pick: <T>(items: readonly T[]): T => items[below(items.length)]!,
    }
}

const totalShards = 2
const shard0Guilds = ["100", "104"] as const
const shard1Guilds = [String((1n << 22n) + 100n), String((1n << 22n) + 104n)] as const
const guildsByShard: readonly (readonly string[])[] = [shard0Guilds, shard1Guilds]
const channels = ["200", "201", "202"] as const
const voiceErrorCodes = ["VOICE_CHANNEL_FULL", "VOICE_NOT_CONNECTED", "STAGE_FULL", "STAGE_NOT_FOUND"] as const
const nonVoiceErrorCodes = ["OTHER_ERROR", "RATE_LIMITED", "INVALID_PAYLOAD"] as const

interface SubmittedCommand {
    readonly seq: number
    readonly shardId: number
    readonly guildId: string
    readonly channelId: string
}

interface PendingSubmitGate {
    readonly shardId: number
    readonly guildId: string
    readonly channelId: string
    readonly deferred: Deferred.Deferred<void, SubmitFailure>
    resolved: boolean
}

function makeGrant(guildId: string, channelId: string, token: string): VoiceServerUpdate {
    return Object.freeze({
        connectionId: `conn-${token}`,
        channelId,
        guildId,
        endpoint: "wss://voice.fluxer.app",
        token,
        p2p: false,
        iceServers: Object.freeze([]),
        e2eeKey: null,
        fluxerVoice: false,
        regionId: null,
        mediaTransport: null,
        room: null,
        shard: null,
    })
}

/** Queue wait past every timeout below, for scenarios that must not see the join sent again */
const neverResentMs = 60_000

function makeQueued(guildId: string, channelId: string, retryAfterMs = 20): VoiceJoinQueued {
    return Object.freeze({ guildId, channelId, retryAfterMs })
}

type ShardSubmit = (
    op: number,
    d: unknown,
    sent?: () => void,
    logApplication?: boolean,
) => Effect.Effect<void, SubmitFailure>

function makeMultiShardHost() {
    const events = new EventBus()
    const shardStates: ConnectionState[] = Array.from({ length: totalShards }, () => "Connected")
    const stateListeners = new Map<number, Set<(state: ConnectionState) => void>>()
    for (let shardId = 0; shardId < totalShards; shardId++) stateListeners.set(shardId, new Set())
    let closed = false
    let submitSeq = 0
    const submitted: SubmittedCommand[] = []
    const pendingSubmits: PendingSubmitGate[] = []
    let nextSubmitMode: "sync" | "busy" | "closed" | "deferred" = "sync"
    let onSubmit: ((command: SubmittedCommand) => void) | undefined

    const shards = new Map<
        number,
        {
            readonly state: ConnectionState
            readonly submit: ShardSubmit
            readonly sessionEpoch: number
        }
    >()
    const sessionEpochs = Array.from({ length: totalShards }, () => 1)
    // As in the client, every connection of a shard has its own submit function
    const submits: ShardSubmit[] = []

    const connect =
        (shardId: number): ShardSubmit =>
        (op, d, sent) =>
            Effect.suspend((): Effect.Effect<void, SubmitFailure> => {
                const mode = nextSubmitMode
                nextSubmitMode = "sync"
                if (mode === "busy") return Effect.fail("busy")
                if (mode === "closed") return Effect.fail("closed")
                const payload = d as { readonly guild_id: string; readonly channel_id: string }
                if (mode === "deferred") {
                    const deferred = Deferred.makeUnsafe<void, SubmitFailure>()
                    const gate: PendingSubmitGate = {
                        shardId,
                        guildId: payload.guild_id,
                        channelId: payload.channel_id,
                        deferred,
                        resolved: false,
                    }
                    pendingSubmits.push(gate)
                    return Deferred.await(deferred).pipe(
                        Effect.tap(() =>
                            Effect.sync(() => {
                                const command: SubmittedCommand = {
                                    seq: ++submitSeq,
                                    shardId,
                                    guildId: payload.guild_id,
                                    channelId: payload.channel_id,
                                }
                                submitted.push(command)
                                sent?.()
                                onSubmit?.(command)
                            }),
                        ),
                    )
                }
                return Effect.sync(() => {
                    expect(op).toBe(Opcode.voiceStateUpdate)
                    const command: SubmittedCommand = {
                        seq: ++submitSeq,
                        shardId,
                        guildId: payload.guild_id,
                        channelId: payload.channel_id,
                    }
                    submitted.push(command)
                    sent?.()
                    onSubmit?.(command)
                })
            })

    for (let shardId = 0; shardId < totalShards; shardId++) {
        submits.push(connect(shardId))
        shards.set(shardId, {
            get state() {
                return shardStates[shardId]!
            },
            get submit() {
                return submits[shardId]!
            },
            get sessionEpoch() {
                return sessionEpochs[shardId]!
            },
        })
    }

    const host: VoiceJoinWaitHost = {
        state: {
            closingOrClosed: () => closed,
            plan: { totalShards },
            shards,
            subscribeGateway: (guildId, listener) => {
                const shardId = guildId === undefined ? 0 : guildShardId(guildId, totalShards)
                const bucket = stateListeners.get(shardId)!
                bucket.add(listener)
                listener(shardStates[shardId]!)
                return () => {
                    bucket.delete(listener)
                }
            },
        },
        events,
    }

    const totalStateListeners = () => {
        let total = 0
        for (const bucket of stateListeners.values()) total += bucket.size
        return total
    }

    const setShardState = (shardId: number, next: ConnectionState) => {
        shardStates[shardId] = next
        // As in the client, only a Resume, which comes back from Recovering, keeps the session
        if (next === "Disconnected") sessionEpochs[shardId]! += 1
        if (next === "Closed") closed = true
        if (next === "Connected") submits[shardId] = connect(shardId)
        for (const listener of [...stateListeners.get(shardId)!]) listener(next)
    }

    const closeAll = () => {
        closed = true
        for (let shardId = 0; shardId < totalShards; shardId++) {
            shardStates[shardId] = "Closed"
            for (const listener of [...stateListeners.get(shardId)!]) listener("Closed")
        }
        for (const gate of pendingSubmits) {
            if (!gate.resolved) {
                gate.resolved = true
                Deferred.doneUnsafe(gate.deferred, Effect.fail("closed"))
            }
        }
        events.stop()
    }

    return {
        host,
        events,
        submitted,
        pendingSubmits,
        stateListeners,
        totalStateListeners,
        isClosed: () => closed,
        shardState: (shardId: number) => shardStates[shardId]!,
        setNextSubmitMode: (mode: "sync" | "busy" | "closed" | "deferred") => {
            nextSubmitMode = mode
        },
        setOnSubmit: (fn: ((command: SubmittedCommand) => void) | undefined) => {
            onSubmit = fn
        },
        setShardState,
        closeAll,
    }
}

const settleFibers = Effect.gen(function* () {
    for (let turn = 0; turn < 4; turn++) yield* TestClock.adjust(0)
})

function assertTypedFailureOrInterrupt(
    exit: Exit.Exit<VoiceServerUpdate, VoiceFailure>,
    explicitlyInterrupted: boolean,
    context: string,
): void {
    if (!Exit.isFailure(exit)) return
    expect(Cause.hasDies(exit.cause), `${context}: unexpected defect ${Cause.pretty(exit.cause)}`).toBe(false)
    if (Cause.hasInterruptsOnly(exit.cause)) {
        expect(explicitlyInterrupted, `${context}: unexpected unrequested interrupt`).toBe(true)
        return
    }
    const failReason = exit.cause.reasons.find((reason) => reason._tag === "Fail")
    expect(failReason, `${context}: missing typed Fail reason`).toBeDefined()
    if (failReason?._tag === "Fail") {
        const error = failReason.error
        const isValid = error instanceof VoiceError || error instanceof ClientClosedError
        expect(isValid, `${context}: non-typed error ${String(error)}`).toBe(true)
        if (error instanceof VoiceError) {
            expect(error.operation, `${context}: VoiceError operation`).toBe("voice.joinAndWait")
        }
    }
}

function assertZeroListeners(harness: ReturnType<typeof makeMultiShardHost>, context: string): void {
    expect(harness.events.hasSources("voiceServerUpdate"), `${context}: leaked voiceServerUpdate listener`).toBe(false)
    expect(harness.events.hasSources("voiceJoinQueued"), `${context}: leaked voiceJoinQueued listener`).toBe(false)
    expect(harness.events.hasSources("gatewayError"), `${context}: leaked gatewayError listener`).toBe(false)
    expect(harness.totalStateListeners(), `${context}: leaked stateListeners`).toBe(0)
}

/** Let the joins expire whose answer this scenario left out, which the next voice event on the shard makes visible */
const expireJoins = (harness: ReturnType<typeof makeMultiShardHost>, shardId: number) =>
    Effect.gen(function* () {
        yield* TestClock.adjust(openVoiceJoinMs)
        harness.events.offer("gatewayError", { shardId, d: { code: "VOICE_CHANNEL_FULL", message: "" } }, 32, shardId)
        yield* settleFibers
    })

function runWithTestClock<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
    return Effect.runPromise(
        effect.pipe(Random.withSeed(String(baseSeed)), Effect.provide(TestClock.layer({ warningDelay: "10 seconds" }))),
    )
}

describe("voice-workflow seeded property and state-machine invariants", () => {
    test("random multi-shard state-machine sequences preserve permit balance, typed errors and zero listener leaks", async () => {
        for (let trial = 0; trial < stateMachineTrials; trial++) {
            const seed = (baseSeed + trial * 271) >>> 0
            const rng = prng(seed)
            const trace: string[] = []
            let currentStep = -1

            try {
                await runWithTestClock(
                    Effect.gen(function* () {
                        const harness = makeMultiShardHost()

                        // Verify test guild shard routing matches totalShards
                        for (const guildId of shard0Guilds) expect(guildShardId(guildId, totalShards)).toBe(0)
                        for (const guildId of shard1Guilds) expect(guildShardId(guildId, totalShards)).toBe(1)

                        interface TrackedJoin {
                            readonly id: number
                            readonly shardId: number
                            readonly guildId: string
                            readonly channelId: string
                            readonly timeoutMs: number
                            readonly startedAtStep: number
                            readonly fiber: Fiber.Fiber<VoiceServerUpdate, VoiceFailure>
                            interrupted: boolean
                            checked: boolean
                        }

                        const joins: TrackedJoin[] = []
                        const emittedGrants = new Map<
                            string,
                            { readonly guildId: string; readonly channelId: string; readonly step: number }
                        >()
                        let nextJoinId = 1
                        let nextGrantSeq = 1

                        const checkSettledJoins = (step: number) => {
                            const context = JSON.stringify({ seed, trial, step, trace })
                            for (const join of joins) {
                                if (join.checked) continue
                                const exit = join.fiber.pollUnsafe()
                                if (exit === undefined) continue
                                join.checked = true
                                if (Exit.isSuccess(exit)) {
                                    const grant = exit.value
                                    expect(grant.guildId, `${context}: grant guildId mismatch`).toBe(join.guildId)
                                    expect(grant.channelId, `${context}: grant channelId mismatch`).toBe(join.channelId)
                                    expect(grant.token, `${context}: grant token should not be null`).not.toBeNull()
                                    const record = grant.token === null ? undefined : emittedGrants.get(grant.token)
                                    expect(record, `${context}: unknown grant token ${grant.token}`).toBeDefined()
                                    expect(
                                        record!.step >= join.startedAtStep,
                                        `${context}: join accepted grant emitted before it started`,
                                    ).toBe(true)
                                } else {
                                    assertTypedFailureOrInterrupt(exit, join.interrupted, context)
                                }
                            }
                        }

                        const steps = 65
                        for (let step = 0; step < steps; step++) {
                            currentStep = step
                            const activeJoins = joins.filter((item) => item.fiber.pollUnsafe() === undefined)
                            const roll = rng.below(100)

                            if (rng.chance(0.12) && !harness.isClosed()) {
                                const shardId = rng.below(totalShards)
                                const channelId = rng.pick(channels)
                                const connectionId = rng.chance(0.3) ? `conn-g-${rng.below(nextGrantSeq)}` : undefined
                                const shard = harness.host.state.shards.get(shardId)!
                                trace.push(`${step}:plainJoin(s${shardId},c${channelId},${connectionId})`)
                                if (shard.state === "Connected") {
                                    harness.setNextSubmitMode("sync")
                                    yield* submitVoiceState(harness.host, shardId, shard.submit!, {
                                        guild_id: rng.pick(guildsByShard[shardId]!),
                                        channel_id: channelId,
                                        ...(connectionId === undefined ? {} : { connection_id: connectionId }),
                                        self_mute: false,
                                        self_deaf: false,
                                    })
                                }
                                yield* settleFibers
                            } else if (roll < 28 && activeJoins.length < 8) {
                                const shardId = rng.below(totalShards)
                                const guildId = rng.pick(guildsByShard[shardId]!)
                                const channelId = rng.pick(channels)
                                const timeoutMs = rng.pick([20, 40, 80, 150, 300])
                                const submitModeRoll = rng.below(100)
                                const submitMode =
                                    submitModeRoll < 78
                                        ? "sync"
                                        : submitModeRoll < 86
                                          ? "busy"
                                          : submitModeRoll < 92
                                            ? "closed"
                                            : "deferred"
                                harness.setNextSubmitMode(submitMode)
                                const id = nextJoinId++
                                trace.push(
                                    `${step}:startJoin(j${id},s${shardId},g${guildId},c${channelId},t${timeoutMs},${submitMode})`,
                                )
                                const fiber = yield* Effect.forkChild(
                                    joinVoiceAndWait(harness.host, { guildId, channelId }, { timeoutMs }),
                                )
                                joins.push({
                                    id,
                                    shardId,
                                    guildId,
                                    channelId,
                                    timeoutMs,
                                    startedAtStep: step,
                                    fiber,
                                    interrupted: false,
                                    checked: false,
                                })
                                yield* settleFibers
                            } else if (roll < 46) {
                                // Emit VoiceServerUpdate for an active/recent or random target
                                const target =
                                    activeJoins.length > 0 && rng.chance(0.75)
                                        ? rng.pick(activeJoins)
                                        : {
                                              shardId: rng.below(totalShards),
                                              guildId: rng.pick(guildsByShard[rng.below(totalShards)]!),
                                              channelId: rng.pick(channels),
                                          }
                                const token = `g-${nextGrantSeq++}`
                                emittedGrants.set(token, {
                                    guildId: target.guildId,
                                    channelId: target.channelId,
                                    step,
                                })
                                trace.push(
                                    `${step}:emitGrant(${token},g${target.guildId},c${target.channelId},s${target.shardId})`,
                                )
                                harness.events.offer(
                                    "voiceServerUpdate",
                                    makeGrant(target.guildId, target.channelId, token),
                                    64,
                                    target.shardId,
                                )
                                yield* settleFibers
                            } else if (roll < 58) {
                                // Emit VOICE_JOIN_QUEUED, optionally with a same-tick burst
                                const target =
                                    activeJoins.length > 0 && rng.chance(0.8)
                                        ? rng.pick(activeJoins)
                                        : {
                                              shardId: rng.below(totalShards),
                                              guildId: rng.pick(guildsByShard[rng.below(totalShards)]!),
                                              channelId: rng.pick(channels),
                                          }
                                const burst = rng.below(4)
                                trace.push(
                                    `${step}:emitQueued(g${target.guildId},c${target.channelId},s${target.shardId},burst=${burst})`,
                                )
                                harness.events.offer(
                                    "voiceJoinQueued",
                                    makeQueued(target.guildId, target.channelId),
                                    48,
                                    target.shardId,
                                )
                                if (burst === 1) {
                                    const code = rng.pick(voiceErrorCodes)
                                    harness.events.offer(
                                        "gatewayError",
                                        { shardId: target.shardId, d: { code, message: "same-tick" } },
                                        32,
                                        target.shardId,
                                    )
                                } else if (burst === 2) {
                                    const token = `burst-${nextGrantSeq++}`
                                    emittedGrants.set(token, {
                                        guildId: target.guildId,
                                        channelId: target.channelId,
                                        step,
                                    })
                                    harness.events.offer(
                                        "voiceServerUpdate",
                                        makeGrant(target.guildId, target.channelId, token),
                                        64,
                                        target.shardId,
                                    )
                                } else if (burst === 3) {
                                    harness.events.offer(
                                        "voiceJoinQueued",
                                        makeQueued(target.guildId, target.channelId),
                                        48,
                                        target.shardId,
                                    )
                                }
                                yield* settleFibers
                            } else if (roll < 71) {
                                // Emit gatewayError: VOICE_*, STAGE_*, non-voice or cross-shard
                                const shardId = rng.chance(0.15) ? totalShards : rng.below(totalShards)
                                const code = rng.chance(0.75) ? rng.pick(voiceErrorCodes) : rng.pick(nonVoiceErrorCodes)
                                trace.push(`${step}:emitGatewayError(s${shardId},${code})`)
                                harness.events.offer(
                                    "gatewayError",
                                    { shardId, d: { code, message: "fuzz" } },
                                    32,
                                    shardId,
                                )
                                yield* settleFibers
                            } else if (roll < 81 && activeJoins.length > 0) {
                                const victim = rng.pick(activeJoins)
                                victim.interrupted = true
                                trace.push(`${step}:interruptJoin(j${victim.id})`)
                                yield* Fiber.interrupt(victim.fiber)
                                yield* settleFibers
                            } else if (roll < 89) {
                                const delta = rng.pick([10, 25, 50, 100, 200])
                                trace.push(`${step}:advanceClock(${delta})`)
                                yield* TestClock.adjust(delta)
                                yield* settleFibers
                            } else if (roll < 93) {
                                // Resolve any deferred submit gate or toggle shard connection state
                                const openGate = harness.pendingSubmits.find((item) => !item.resolved)
                                if (openGate !== undefined && rng.chance(0.5)) {
                                    openGate.resolved = true
                                    const ok = rng.chance(0.7)
                                    trace.push(`${step}:resolveSubmit(s${openGate.shardId},ok=${ok})`)
                                    Deferred.doneUnsafe(
                                        openGate.deferred,
                                        ok ? Effect.void : Effect.fail(rng.chance(0.5) ? "busy" : "closed"),
                                    )
                                } else {
                                    const shardId = rng.below(totalShards)
                                    if (!harness.isClosed()) {
                                        if (harness.shardState(shardId) === "Connected") {
                                            const next = rng.chance(0.5) ? "Recovering" : "Disconnected"
                                            trace.push(`${step}:disconnectShard(s${shardId},${next})`)
                                            harness.setShardState(shardId, next)
                                        } else {
                                            trace.push(`${step}:reconnectShard(s${shardId})`)
                                            harness.setShardState(shardId, "Connected")
                                        }
                                    }
                                }
                                yield* settleFibers
                            } else if (roll < 97) {
                                // Overflow one EventSource on EventBus with a > 4 MiB frame size
                                const kind = rng.pick(["voiceServerUpdate", "voiceJoinQueued", "gatewayError"] as const)
                                trace.push(`${step}:overflowSource(${kind})`)
                                if (kind === "voiceServerUpdate") {
                                    harness.events.offer(
                                        "voiceServerUpdate",
                                        makeGrant("999", "999", "ovf"),
                                        5_000_000,
                                        0,
                                    )
                                } else if (kind === "voiceJoinQueued") {
                                    harness.events.offer("voiceJoinQueued", makeQueued("999", "999"), 5_000_000, 0)
                                } else {
                                    harness.events.offer(
                                        "gatewayError",
                                        { shardId: 0, d: { code: "VOICE_CHANNEL_FULL", message: "overflow" } },
                                        5_000_000,
                                        0,
                                    )
                                }
                                yield* settleFibers
                            } else if (!harness.isClosed() && step > steps / 2) {
                                trace.push(`${step}:closeClient`)
                                harness.closeAll()
                                yield* settleFibers
                            }

                            checkSettledJoins(step)
                        }

                        // Drain phase: resolve any pending submit gates, reset submit mode to sync, advance past max
                        // timeout and await every join
                        currentStep = steps
                        harness.setNextSubmitMode("sync")
                        for (let pass = 0; pass < 3; pass++) {
                            for (const gate of harness.pendingSubmits) {
                                if (!gate.resolved) {
                                    gate.resolved = true
                                    Deferred.doneUnsafe(gate.deferred, Effect.fail("closed"))
                                }
                            }
                            yield* TestClock.adjust(500)
                            yield* settleFibers
                        }
                        for (const join of joins) {
                            const exit = yield* Fiber.await(join.fiber)
                            if (!join.checked) {
                                join.checked = true
                                const context = JSON.stringify({ seed, trial, step: currentStep, trace })
                                if (Exit.isSuccess(exit)) {
                                    expect(exit.value.guildId, context).toBe(join.guildId)
                                    expect(exit.value.channelId, context).toBe(join.channelId)
                                } else {
                                    assertTypedFailureOrInterrupt(exit, join.interrupted, context)
                                }
                            }
                        }

                        const drainContext = JSON.stringify({ seed, trial, step: "drain", trace })
                        if (harness.isClosed()) {
                            // Closed client must retain zero listeners and reject new joins with ClientClosedError
                            assertZeroListeners(harness, drainContext)
                            const postClose = yield* Effect.exit(
                                joinVoiceAndWait(
                                    harness.host,
                                    { guildId: shard0Guilds[0], channelId: channels[0] },
                                    { timeoutMs: 50 },
                                ),
                            )
                            expect(Exit.isFailure(postClose), drainContext).toBe(true)
                            if (Exit.isFailure(postClose)) {
                                const reason = postClose.cause.reasons[0]
                                expect(reason?._tag, drainContext).toBe("Fail")
                                if (reason?._tag === "Fail") expect(reason.error).toBeInstanceOf(ClientClosedError)
                            }
                        } else {
                            // Disconnect and reconnect each shard to clear any remaining passive stale-join watchers,
                            // verify zero listener leaks, then prove permit balance === 1 with a fresh probe join per shard
                            for (let shardId = 0; shardId < totalShards; shardId++) {
                                harness.setShardState(shardId, "Disconnected")
                            }
                            yield* settleFibers
                            assertZeroListeners(harness, `${drainContext}:after-disconnect`)

                            for (let shardId = 0; shardId < totalShards; shardId++) {
                                harness.setShardState(shardId, "Connected")
                                harness.setNextSubmitMode("sync")
                                const probeGuild = guildsByShard[shardId]![0]!
                                const probeChannel = channels[0]
                                const probeGrant = makeGrant(probeGuild, probeChannel, `probe-s${shardId}-${trial}`)
                                harness.setOnSubmit((cmd) => {
                                    if (cmd.shardId === shardId && cmd.guildId === probeGuild) {
                                        harness.events.offer("voiceServerUpdate", probeGrant, 64, shardId)
                                    }
                                })
                                const probeFiber = yield* Effect.forkChild(
                                    joinVoiceAndWait(
                                        harness.host,
                                        { guildId: probeGuild, channelId: probeChannel },
                                        { timeoutMs: 100 },
                                    ),
                                )
                                yield* settleFibers
                                if (probeFiber.pollUnsafe() === undefined) yield* TestClock.adjust(150)
                                const probeExit = yield* Fiber.await(probeFiber)
                                harness.setOnSubmit(undefined)
                                expect(
                                    Exit.isSuccess(probeExit),
                                    `${drainContext}: permit leak on shard ${shardId}`,
                                ).toBe(true)
                                if (Exit.isSuccess(probeExit)) expect(probeExit.value).toEqual(probeGrant)
                                assertZeroListeners(harness, `${drainContext}:after-probe-s${shardId}`)
                            }
                            harness.closeAll()
                            assertZeroListeners(harness, `${drainContext}:after-close`)
                        }
                    }),
                )
            } catch (error) {
                throw new Error(
                    `Voice workflow property failed: ${JSON.stringify({ seed, trial, step: currentStep, trace })}\n${
                        error instanceof Error ? error.message : String(error)
                    }`,
                    { cause: error },
                )
            }
        }
    })

    test("deferred-refusal expiry (absorbGrant: false), VOICE_JOIN_QUEUED unblock and stale-grant isolation hold across random topologies", async () => {
        for (let trial = 0; trial < targetedPropertyTrials; trial++) {
            const seed = (baseSeed + 50_000 + trial * 389) >>> 0
            const rng = prng(seed)
            const trace: string[] = []

            try {
                await runWithTestClock(
                    Effect.gen(function* () {
                        const harness = makeMultiShardHost()
                        const shardId = rng.below(totalShards)
                        const guildA = rng.pick(guildsByShard[shardId]!)
                        const guildB = rng.pick(guildsByShard[shardId]!)
                        const chanA = rng.pick(channels)
                        const chanB = rng.pick(channels)
                        const refusalCode = rng.pick(voiceErrorCodes)
                        const lateRefusalCode = rng.pick(voiceErrorCodes)
                        const scenario = trial % 3
                        trace.push(
                            `scenario=${scenario} s=${shardId} gA=${guildA} cA=${chanA} gB=${guildB} cB=${chanB}`,
                        )

                        if (scenario === 0) {
                            // Deferred-refusal expiry (absorbGrant: false):
                            // Join 1 times out unanswered -> Join 2 sends and gets refusal (deferred) -> expires with
                            // VoiceError(refused, refusalCode) -> either fresh same-channel retry accepts its grant OR
                            // next join absorbs one late refusal without failing immediately
                            const j1 = yield* Effect.forkChild(
                                joinVoiceAndWait(
                                    harness.host,
                                    { guildId: guildA, channelId: chanA },
                                    { timeoutMs: 25 },
                                ),
                            )
                            yield* TestClock.adjust(30)
                            yield* settleFibers
                            const e1 = yield* Fiber.await(j1)
                            expect(Exit.isFailure(e1)).toBe(true)

                            const j2 = yield* Effect.forkChild(
                                joinVoiceAndWait(
                                    harness.host,
                                    { guildId: guildA, channelId: chanA },
                                    { timeoutMs: 40 },
                                ),
                            )
                            yield* settleFibers
                            harness.events.offer(
                                "gatewayError",
                                { shardId, d: { code: refusalCode, message: "deferred" } },
                                32,
                                shardId,
                            )
                            yield* settleFibers
                            expect(j2.pollUnsafe()).toBeUndefined()

                            yield* TestClock.adjust(45)
                            yield* settleFibers
                            const e2 = yield* Fiber.await(j2)
                            expect(Exit.isFailure(e2)).toBe(true)
                            if (Exit.isFailure(e2) && e2.cause.reasons[0]?._tag === "Fail") {
                                expect(e2.cause.reasons[0].error).toBeInstanceOf(VoiceError)
                                expect(e2.cause.reasons[0].error).toMatchObject({
                                    reason: "refused",
                                    gatewayErrorCode: refusalCode,
                                })
                            }

                            if (rng.chance(0.5)) {
                                // Same-channel retry must NEVER discard its own fresh grant
                                const freshGrant = makeGrant(guildA, chanA, `fresh-retry-${trial}`)
                                harness.setOnSubmit(() => {
                                    harness.events.offer("voiceServerUpdate", freshGrant, 64, shardId)
                                })
                                const retry = yield* joinVoiceAndWait(
                                    harness.host,
                                    { guildId: guildA, channelId: chanA },
                                    { timeoutMs: 100 },
                                )
                                harness.setOnSubmit(undefined)
                                expect(retry).toEqual(freshGrant)
                            } else {
                                // Subsequent join still absorbs one late refusal and succeeds on its own grant
                                const j3 = yield* Effect.forkChild(
                                    joinVoiceAndWait(
                                        harness.host,
                                        { guildId: guildB, channelId: chanB },
                                        { timeoutMs: 200 },
                                    ),
                                )
                                yield* settleFibers
                                harness.events.offer(
                                    "gatewayError",
                                    { shardId, d: { code: lateRefusalCode, message: "late" } },
                                    32,
                                    shardId,
                                )
                                yield* settleFibers
                                expect(j3.pollUnsafe()).toBeUndefined()
                                const grant3 = makeGrant(guildB, chanB, `after-late-refusal-${trial}`)
                                harness.events.offer("voiceServerUpdate", grant3, 64, shardId)
                                yield* settleFibers
                                expect(yield* Fiber.join(j3)).toEqual(grant3)
                            }
                            yield* expireJoins(harness, shardId)
                            assertZeroListeners(harness, `scenario0 trial=${trial}`)
                        } else if (scenario === 1) {
                            // VOICE_JOIN_QUEUED immediately unblocks the next caller on the SAME shard
                            const j1 = yield* Effect.forkChild(
                                joinVoiceAndWait(
                                    harness.host,
                                    { guildId: guildA, channelId: chanA },
                                    { timeoutMs: 500 },
                                ),
                            )
                            const j2 = yield* Effect.forkChild(
                                joinVoiceAndWait(
                                    harness.host,
                                    { guildId: guildB, channelId: chanB },
                                    { timeoutMs: 500 },
                                ),
                            )
                            yield* settleFibers
                            // Only j1 holds the permit and submitted opcode 4 so far
                            expect(harness.submitted).toHaveLength(1)

                            harness.events.offer(
                                "voiceJoinQueued",
                                makeQueued(guildA, chanA, neverResentMs),
                                48,
                                shardId,
                            )
                            yield* settleFibers
                            // j2 must now immediately acquire the shard permit and submit opcode 4 while j1 stays pending
                            expect(harness.submitted).toHaveLength(2)
                            expect(j1.pollUnsafe()).toBeUndefined()

                            const grant2 = makeGrant(guildB, chanB, `unblocked-j2-${trial}`)
                            harness.events.offer("voiceServerUpdate", grant2, 64, shardId)
                            yield* settleFibers
                            expect(yield* Fiber.join(j2)).toEqual(grant2)

                            if (guildA === guildB && chanA === chanB) {
                                // Same (guild, channel): grant2 also resolved queued j1
                                expect(yield* Fiber.join(j1)).toEqual(grant2)
                            } else {
                                expect(j1.pollUnsafe()).toBeUndefined()
                                const grant1 = makeGrant(guildA, chanA, `queued-j1-${trial}`)
                                harness.events.offer("voiceServerUpdate", grant1, 64, shardId)
                                yield* settleFibers
                                expect(yield* Fiber.join(j1)).toEqual(grant1)
                            }
                            assertZeroListeners(harness, `scenario1 trial=${trial}`)
                        } else {
                            // Stale grant from a timed-out same-channel retry must NEVER resolve an earlier queued join
                            const q1 = yield* Effect.forkChild(
                                joinVoiceAndWait(
                                    harness.host,
                                    { guildId: guildA, channelId: chanA },
                                    { timeoutMs: 500 },
                                ),
                            )
                            yield* settleFibers
                            harness.events.offer(
                                "voiceJoinQueued",
                                makeQueued(guildA, chanA, neverResentMs),
                                48,
                                shardId,
                            )
                            yield* settleFibers
                            expect(q1.pollUnsafe()).toBeUndefined()

                            // Retry on exact same (guildA, chanA) times out -> records stale join with absorbGrant: true
                            const retryTimeout = yield* Effect.forkChild(
                                joinVoiceAndWait(
                                    harness.host,
                                    { guildId: guildA, channelId: chanA },
                                    { timeoutMs: 25 },
                                ),
                            )
                            yield* TestClock.adjust(30)
                            yield* settleFibers
                            const timeoutExit = yield* Fiber.await(retryTimeout)
                            expect(Exit.isFailure(timeoutExit)).toBe(true)

                            // Optionally start an active third join on the same channel before the stale grant arrives
                            const withActiveThird = rng.chance(0.5)
                            const j3 = withActiveThird
                                ? yield* Effect.forkChild(
                                      joinVoiceAndWait(
                                          harness.host,
                                          { guildId: guildA, channelId: chanA },
                                          { timeoutMs: 400 },
                                      ),
                                  )
                                : undefined
                            yield* settleFibers

                            // Late stale grant MUST be absorbed and resolve NEITHER q1 NOR j3
                            const staleGrant = makeGrant(guildA, chanA, `stale-${trial}`)
                            harness.events.offer("voiceServerUpdate", staleGrant, 64, shardId)
                            yield* settleFibers
                            expect(q1.pollUnsafe()).toBeUndefined()
                            if (j3) expect(j3.pollUnsafe()).toBeUndefined()

                            // Fresh grant resolves q1 (and j3 if active) cleanly with zero remaining listeners
                            const freshGrant = makeGrant(guildA, chanA, `fresh-${trial}`)
                            harness.events.offer("voiceServerUpdate", freshGrant, 64, shardId)
                            yield* settleFibers
                            expect(yield* Fiber.join(q1)).toEqual(freshGrant)
                            if (j3) expect(yield* Fiber.join(j3)).toEqual(freshGrant)
                            assertZeroListeners(harness, `scenario2 trial=${trial}`)
                        }

                        // Final permit-balance probe on the shard
                        const probeGrant = makeGrant(guildA, chanA, `final-probe-${trial}`)
                        harness.setOnSubmit(() => {
                            harness.events.offer("voiceServerUpdate", probeGrant, 64, shardId)
                        })
                        expect(
                            yield* joinVoiceAndWait(
                                harness.host,
                                { guildId: guildA, channelId: chanA },
                                { timeoutMs: 100 },
                            ),
                        ).toEqual(probeGrant)
                        assertZeroListeners(harness, `final-probe trial=${trial}`)
                        harness.closeAll()
                    }),
                )
            } catch (error) {
                throw new Error(
                    `Voice targeted property failed: ${JSON.stringify({ seed, trial, trace })}\n${
                        error instanceof Error ? error.message : String(error)
                    }`,
                    { cause: error },
                )
            }
        }
    })
})
