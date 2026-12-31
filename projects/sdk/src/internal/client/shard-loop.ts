/**
 * One shard's connection loop: Discovery, gateway attempts, readiness and retries until a permanent failure.
 * Invariant: Each assigned shard has exactly one loop with its own session, sequence, heartbeat timing and backoff.
 * Startup and recovery use separate retry policies, server-required waits are respected, the loop attempts Resume
 * before a new session when the protocol permits it, and it stops on permanent failures, cancellation or SDK defects.
 * A successful Resume replays every retained dispatch after the session's sequence. Fluxer refuses the Resume with
 * INVALID_SESSION instead when it dropped a needed dispatch (the replay buffer in
 * fluxer_gateway/src/fluxer_gateway/session/replay_buffer.gleam and session/server.gleam at 66cede64), so guild caches survive a successful Resume and are
 * released only when the next handshake is a new session. Cached threads are the exception: Fluxer never replays
 * THREAD_LIST_SYNC, so the client drops a resumed shard's threads.
 * Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Pull from "effect/Pull"
import * as Random from "effect/Random"
import * as Schedule from "effect/Schedule"
import * as Scope from "effect/Scope"
import type { ConnectionState } from "#sdk/client"
import type { GatewayErrorEvent, RawDispatchEvent, ShardReadyEvent } from "#sdk/events"
import {
    ClientClosedError,
    ConnectionError,
    ConnectionTimeoutError,
    RateLimitError,
    type ConnectError,
    type ConnectionFailure,
} from "#sdk/errors"
import type { MessageCore } from "#sdk/messages"
import type { SessionStore } from "#sdk/sharding"
import { nowMs } from "../clock.js"
import type { Configuration } from "../configuration.js"
import type { CountOwner } from "../counts.js"
import { failures, mapCause, mapFailureCause, withDeadline } from "../effect-failures.js"
import { recentlyBlockedMs } from "../event-loop.js"
import type { EventBus } from "../events.js"
import { dispatchEvent, skippedEventPlaceholder, withDispatchFilter } from "../gateway/dispatch-table.js"
import { documentedDispatchTypes } from "../gateway/documented-dispatches.js"
import { primaryFault } from "../failures.js"
import { AttemptFailure, resumableSession, runGatewaySession, type Session } from "../gateway.js"
import { gatewayUrl, type InstanceResolver } from "../instance.js"
import type { ClientLogger, LogInput } from "../logging.js"
import type { MemberChunkOwner } from "../member-chunks.js"
import type { PresenceOwner } from "../presence.js"
import { closeActionText, closeCodeInfo, CloseCode } from "../protocol/gateway.js"
import type { SocketFactory } from "../transport/index.js"
import type { IdentifyFields, SubmitFailure } from "../gateway/commands.js"
import { checkSnapshot, usedSnapshot, type ShardPlan } from "../sharding.js"
import { backoffCeiling, retryDelay, stayedHealthy } from "./backoff.js"
import { invalidateDispatch, shardIntake, type ClientCaches } from "./intake.js"
import { formatDuration, type StartupDeadline } from "./lifetime.js"
import { emitObservation } from "../observer.js"
import { retryableConnection } from "../retryable-connection.js"
import { runShardingHook } from "./sharding-hook.js"

/** Observable per-shard state, owned by the client and updated by this loop */
export interface ShardRuntime {
    readonly shardId: number
    state: ConnectionState
    latency: number | null
    recovery: { phase: "startup" | "recovery"; attempt: number; retryDelayMs: number | null } | null
    session: Session
    /** Paced application command path of the current ready session, or undefined while the shard is not ready */
    submit:
        | ((op: number, d: unknown, sent?: () => void, logApplication?: boolean) => Effect.Effect<void, SubmitFailure>)
        | undefined
    /** Gateway URL this shard's sessions use, known after discovery and recorded in saved session snapshots */
    gatewayUrl: string | undefined
    /** The client-wide number of this shard's current session, assigned at each READY that starts a new session */
    sessionEpoch: number
}

/** A shard's turn to start a new session, taken before its socket opens and held until its Identify or the attempt's end */
export interface IdentifyTurn {
    /** Send Identify once the spacing after this client's previous one has passed, which ends the turn */
    readonly identify: (send: () => void) => Effect.Effect<void>
}

/** What the shard loop needs from its client */
export interface ShardLoopHost<M extends MessageCore> {
    readonly logging: ClientLogger
    readonly instance: InstanceResolver
    readonly caches: ClientCaches<M>
    readonly events: EventBus<M>
    readonly presence: PresenceOwner
    readonly counts: CountOwner
    readonly memberChunks: MemberChunkOwner
    readonly sockets: SocketFactory
    /** The client's aggregate state */
    readonly state: () => ConnectionState
    /** Record a shard transition and recompute the client state */
    readonly setShardState: (shard: ShardRuntime, state: ConnectionState) => void
    /** Release a shard's guild-scoped cache entries once an established or restored session needs a new session, and
     * again when each new session's READY is accepted, including the first, because partial replay and reads stored
     * before it, during an outage or before connecting, may be stale and pending reads must not store them. It runs
     * before the frames after READY, which carry the communities that refill the caches
     */
    readonly newSession?: (shardId: number) => void
    /** The next client-wide session number, which never repeats within the client */
    readonly nextSessionEpoch: () => number
    /** Wait for this shard's turn to start a new session. The turn ends with the scope at the latest */
    readonly identifyTurn: (shardId: number) => Effect.Effect<IdentifyTurn, AttemptFailure, Scope.Scope>
    /** Optional Identify fields, computed when this shard sends Identify */
    readonly identifyFields: (shardId: number) => IdentifyFields
    /** Configured session persistence, loaded once at the first attempt */
    readonly sessions: SessionStore | undefined
    /** Whether shutdown will save this shard's session after its socket closes */
    readonly saveSessionOnClose: (shardId: number) => boolean
    /** Observe each accepted READY body, seeding DM cache and returning the decoded ShardReadyEvent */
    readonly readyUser?: (body: unknown, shardId: number, sessionEpoch: number) => ShardReadyEvent | undefined
    /**
     * Offer a 4011 (sharding required) closure to automatic sharding. True means the client moves every shard to a
     * larger plan, so this loop ends without logging a permanent failure. A string explains why it does not
     */
    readonly reshard?: (shardId: number) => true | string
    /** Note that this shard resumed a session loaded from the session store, so its guild caches start empty */
    readonly restored?: (shardId: number) => void
    /** Note that this shard resumed a session, after Fluxer replayed the missed dispatches it retained */
    readonly resumed?: (shardId: number) => void
    /** Whether a waiting voice.joinAndWait call reports this Gateway Error frame, so the log can stay quiet about it */
    readonly reportsVoiceRefusal?: (shardId: number, body: unknown, now: number) => boolean
    /** Track asynchronous gateway frame work (such as zstd compression or decompression) while in flight */
    readonly onPendingGatewayFrame?: ((delta: 1 | -1) => void) | undefined
}

/** One loop's inputs */
export interface ShardLoopOptions<M extends MessageCore> {
    readonly host: ShardLoopHost<M>
    readonly configuration: Configuration<M>
    /** Completed once every assigned shard is ready */
    readonly startup: Deferred.Deferred<void, ConnectError>
    readonly shard: ShardRuntime
    /** The client's known shard plan */
    readonly plan: ShardPlan
    /** Logical group startup deadline, including Identify waits, which the group's first Identify may extend */
    readonly deadline: StartupDeadline
    /** Whether the group was ready before this loop started, as after a move to a larger plan, so failures recover */
    readonly established?: boolean
    /** Whether to offer the session store's snapshot, default true. A move to a larger plan starts new sessions */
    readonly loadSessions?: boolean
}

/** Time allowed for one session store call at startup */
const sessionStoreTimeoutMs = 5_000

/** Server protocol anomalies in a row, without a healthy connection between them, after which a shard stops retrying */
const protocolFailureLimit = 3

/** What went wrong in a failed connection stage, before its facts */
const connectionTexts = {
    gateway: {
        network: "The gateway connection failed",
        protocol: "The gateway sent data that the SDK cannot accept",
        closed: "The gateway connection closed",
    },
    discovery: {
        network: "The request for Fluxer's instance information failed",
        protocol: "Fluxer's instance information was invalid",
        closed: "The client closed while it read Fluxer's instance information",
    },
} as const

/** The gateway close code that ended an attempt, from the closure or from a gateway connection error */
function attemptCloseCode(failure: AttemptFailure): number | undefined {
    const error = failure.failure
    return (
        failure.closeCode ??
        (error instanceof ConnectionError && error.phase === "gateway" ? (error.status ?? undefined) : undefined)
    )
}

/** Readable reason for an ended connection attempt as one sentence, including a close code's reviewed meaning */
function attemptExplanation(failure: AttemptFailure): string {
    const error = failure.failure
    if (failure.end === "heartbeatTimeout") return "The gateway did not acknowledge a heartbeat in time"
    if (failure.end === "reconnectRequested") return "The gateway asked the SDK to reconnect"
    if (failure.end === "invalidSession") return "The gateway invalidated the session"
    const closeCode = attemptCloseCode(failure)
    if (closeCode !== undefined) {
        const info = closeCodeInfo(closeCode)
        const reason = failure.closeReason === undefined ? "" : ` (Fluxer's reason: ${failure.closeReason})`
        return `Close code ${closeCode} (${info.name}): ${info.meaning}${reason}`
    }
    if (error instanceof ConnectionError) {
        const detail = error.details.detail
        const code = error.details.transportCode
        const facts = [
            typeof detail === "string" ? detail : undefined,
            typeof code === "string" ? code : undefined,
            error.phase === "discovery" && error.status !== null ? `HTTP ${error.status}` : undefined,
        ].filter((fact) => fact !== undefined)
        return `${connectionTexts[error.phase][error.reason]}${facts.length ? ` (${facts.join(", ")})` : ""}`
    }
    if (error instanceof ConnectionTimeoutError)
        return `The connection attempt did not finish within ${formatDuration(error.timeoutMs)}`
    if (error instanceof RateLimitError)
        return error.source === "gateway"
            ? "Fluxer's gateway rate-limited the connection"
            : "Fluxer rate-limited the request for its instance information"
    return error.message.replace(/\.$/, "")
}

function closeFields(failure: AttemptFailure): { closeCode?: number } {
    const closeCode = attemptCloseCode(failure)
    return closeCode === undefined ? {} : { closeCode }
}

/** The handshake of the next attempt after a retryable failure: Resume with a retained session and sequence, otherwise
 * Identify for a new session. Call it after any session reset, so it follows the attempt the loop will actually make
 */
function nextHandshake(failure: AttemptFailure, session: Session): "resume" | "identify" {
    return !failure.resetSession && resumableSession(session) !== undefined ? "resume" : "identify"
}

/**
 * Readable next step after a retryable failure, following the handshake that nextHandshake reports. With turns set, a
 * new session can start later than the delay, because the shard then still waits for its turn
 */
function nextAction(
    failure: AttemptFailure,
    session: Session,
    delayMs: number,
    { established, turns }: { readonly established: boolean; readonly turns: boolean },
): string {
    const resume = nextHandshake(failure, session) === "resume"
    // A rate-limit close and a rate-limited discovery request both arrive as RateLimitError, and the delay covers the wait.
    // This path always retries, so only the rate-limit wait changes the wording besides Resume or a new session
    const rateLimited = failure.failure instanceof RateLimitError
    const action = closeActionText(rateLimited, resume, formatDuration(delayMs), established)
    return resume || !turns ? action : `${action}, or later while other shards start theirs`
}

/** Whether a discovery failure is worth another attempt */
function retryableDiscovery(error: unknown): boolean {
    return error instanceof RateLimitError || (error instanceof ConnectionError && retryableConnection(error))
}

/** Whether an attempt ended because Fluxer rate-limited discovery and said how long to wait */
function discoveryLimit(failure: AttemptFailure): boolean {
    return (
        failure.failure instanceof RateLimitError &&
        failure.failure.source === "http" &&
        failure.failure.retryAfterMs !== null &&
        failure.failure.retryAfterMs > 0
    )
}

/** The failure kind that log records name */
function failureClassification(failure: AttemptFailure): string {
    return failure.failure instanceof ConnectionError ? failure.failure.reason : failure.failure._tag
}

/** Dispatch types that at least one enabled cache category reads, fixed for the lifetime of the client */
function enabledCacheDispatches<M extends MessageCore>(caches: ClientCaches<M>): ReadonlySet<string> {
    const needed = new Set<string>()
    const add = (types: readonly string[]) => {
        for (const type of types) needed.add(type)
    }
    if (caches.cache !== undefined) {
        add([
            "MESSAGE_CREATE",
            "MESSAGE_UPDATE",
            "MESSAGE_DELETE",
            "MESSAGE_DELETE_BULK",
            "CHANNEL_DELETE",
            "THREAD_DELETE",
            "GUILD_DELETE",
            "GUILD_SYNC",
        ])
    }
    if (caches.resources !== undefined) {
        if (caches.resources.diagnostics("guilds").configured) {
            add(["GUILD_CREATE", "GUILD_SYNC", "GUILD_UPDATE", "GUILD_DELETE", "GUILD_ROLE_DELETE"])
        }
        if (caches.resources.diagnostics("members").configured) {
            add([
                "GUILD_CREATE",
                "GUILD_SYNC",
                "GUILD_DELETE",
                "GUILD_MEMBER_ADD",
                "GUILD_MEMBER_UPDATE",
                "GUILD_MEMBER_REMOVE",
                "GUILD_BAN_ADD",
                "GUILD_BAN_REMOVE",
                "GUILD_ROLE_DELETE",
                "MESSAGE_CREATE",
                "MESSAGE_UPDATE",
                "MESSAGE_REACTION_ADD",
                "MESSAGE_REACTION_ADD_MANY",
                "MESSAGE_REACTION_REMOVE",
                "TYPING_START",
            ])
        }
        if (caches.resources.diagnostics("roles").configured) {
            add([
                "GUILD_CREATE",
                "GUILD_SYNC",
                "GUILD_DELETE",
                "GUILD_ROLE_CREATE",
                "GUILD_ROLE_UPDATE",
                "GUILD_ROLE_UPDATE_BULK",
                "GUILD_ROLE_DELETE",
            ])
        }
        if (caches.resources.diagnostics("emojis").configured) {
            add(["GUILD_CREATE", "GUILD_SYNC", "GUILD_DELETE", "GUILD_EMOJIS_UPDATE"])
        }
        if (caches.resources.diagnostics("stickers").configured) {
            add(["GUILD_CREATE", "GUILD_SYNC", "GUILD_DELETE", "GUILD_STICKERS_UPDATE"])
        }
    }
    if (caches.channelCache !== undefined) {
        add([
            "GUILD_CREATE",
            "GUILD_SYNC",
            "GUILD_DELETE",
            "CHANNEL_CREATE",
            "CHANNEL_UPDATE",
            "CHANNEL_DELETE",
            "CHANNEL_UPDATE_BULK",
            "THREAD_CREATE",
            "THREAD_UPDATE",
            "THREAD_DELETE",
            "THREAD_LIST_SYNC",
            "THREAD_MEMBERS_UPDATE",
            "THREAD_MEMBER_UPDATE",
        ])
    }
    if (caches.userCache.diagnostics("users").configured) {
        add(["USER_UPDATE", "GUILD_MEMBER_UPDATE"])
    }
    if (caches.userCache.diagnostics("directMessages").configured) {
        add([
            "USER_UPDATE",
            "GUILD_MEMBER_UPDATE",
            "CHANNEL_CREATE",
            "CHANNEL_UPDATE",
            "CHANNEL_DELETE",
            "CHANNEL_RECIPIENT_ADD",
            "CHANNEL_RECIPIENT_REMOVE",
        ])
    }
    if (caches.voiceStates !== undefined) {
        add([
            "GUILD_CREATE",
            "GUILD_SYNC",
            "GUILD_DELETE",
            "CHANNEL_DELETE",
            "VOICE_STATE_UPDATE",
            "STAGE_VOICE_STATES_SYNC",
            "CALL_CREATE",
            "CALL_UPDATE",
            "CALL_DELETE",
        ])
    }
    return needed
}

/** Run one shard until its connection fails permanently. The loop never succeeds */
export function runShardLoop<M extends MessageCore>(options: ShardLoopOptions<M>) {
    const { host, configuration, startup, shard, plan, deadline } = options
    const recovery = configuration.recovery
    return Effect.gen(function* () {
        const fiber = yield* Effect.withFiber((fiber) => Effect.succeed(fiber))
        const logger = host.logging
        const log = (input: Omit<LogInput, "shardId" | "category"> & { readonly category?: LogInput["category"] }) =>
            logger.log({ category: "lifecycle", ...input, shardId: shard.shardId }, fiber.context)
        const clock = yield* Clock.Clock
        const now = () => nowMs(clock)
        const intake = shardIntake(host.caches)
        const cachedDispatches = enabledCacheDispatches(host.caches)
        const messageDecoder =
            configuration.onMalformedDispatch === "terminate"
                ? configuration.decodeGatewayMessage
                : withDispatchFilter(configuration.decodeGatewayMessage, (type) => {
                      if (host.events.hasSources("raw") || cachedDispatches.has(type)) return true
                      const event = dispatchEvent(type)
                      if (event === undefined) return true
                      if (host.events.hasSources(event)) return true
                      if (type === "MESSAGE_CREATE") return host.events.hasMessageCollectors()
                      if (type === "MESSAGE_REACTION_ADD" || type === "MESSAGE_REACTION_ADD_MANY")
                          return host.events.hasReactionCollectors()
                      if (type === "MESSAGE_REACTION_REMOVE") return host.events.hasReactionCollectors(true)
                      return false
                  })
        let established = options.established ?? false
        /** Startup attempts that ended because discovery was rate-limited with a wait */
        let limitedDiscoveries = 0
        /** Whether startup has used a saved session, until readiness, including a fallback after partial replay */
        let restoredSession = false
        let attempts = 0
        let recoveryStep = 0
        /** Consecutive attempts that ended with a server protocol anomaly */
        let protocolFailures = 0
        let connectedAt: number | undefined
        let disconnectedAt: number | undefined
        let url: string | undefined
        let inviteBase: string | undefined
        let sessionsLoaded = host.sessions === undefined || options.loadSessions === false
        /** Native recovery schedule step, restarted whenever the recovery sequence restarts */
        let scheduleStep:
            | ((now: number, input: ConnectionFailure) => Pull.Pull<[unknown, Duration.Duration], never, unknown>)
            | undefined
        /** The native schedule's next recovery delay for this failure, or undefined once the schedule has completed */
        const scheduledDelay = (schedule: NonNullable<typeof recovery.schedule>, failure: ConnectionFailure) =>
            Effect.gen(function* () {
                scheduleStep ??= yield* Schedule.toStep(schedule)
                return yield* scheduleStep(yield* Clock.currentTimeMillis, failure).pipe(
                    Effect.map(([, duration]): number | undefined => Duration.toMillis(duration)),
                    Pull.catchDone(() => Effect.succeed(undefined)),
                )
            })
        // A store failure is logged in full and never fails startup: The shard then starts a new session
        const storeCall = <A>(
            operation: "load" | "save",
            run: () => unknown,
            code: "lifecycle.sessionLoadFailed" | "lifecycle.sessionSaveFailed",
            message: string,
        ) => {
            const budgetMs = Math.max(1, Math.min(sessionStoreTimeoutMs, deadline.at - now()))
            return runShardingHook<A>(() => run(), logger.context).pipe(
                Effect.timeoutOrElse({
                    duration: budgetMs,
                    orElse: () =>
                        Effect.fail(
                            // @effect-diagnostics-next-line globalErrorInEffectFailure:off
                            new Error(
                                `The session store's ${operation} did not finish within ${formatDuration(budgetMs)}`,
                            ),
                        ),
                }),
                Effect.map((value) => ({ value })),
                Effect.catch((error) =>
                    Effect.sync(() => {
                        log({ level: "error", code, message, error, origin: "application" })
                        return undefined
                    }),
                ),
            )
        }
        const loadSession = (gatewayUrl: string) =>
            Effect.gen(function* () {
                sessionsLoaded = true
                const loaded = yield* storeCall(
                    "load",
                    () => host.sessions!.load(shard.shardId),
                    "lifecycle.sessionLoadFailed",
                    `Shard ${shard.shardId} could not load its saved session, so it starts a new session`,
                )
                if (loaded === undefined || loaded.value === undefined) return
                const checked = checkSnapshot(loaded.value, gatewayUrl, plan.totalShards, Date.now())
                if ("problem" in checked) {
                    log({
                        level: "warn",
                        code: "lifecycle.sessionSnapshotIgnored",
                        message: `Shard ${shard.shardId} ignored its saved session because ${checked.problem}, so it starts a new session`,
                    })
                    return
                }
                // Fluxer replays every dispatch after the saved sequence, so a second Resume of this snapshot after a crash
                // would repeat the dispatches this process handles. Only the next shutdown saves a resumable session again
                const used = yield* storeCall(
                    "save",
                    () => host.sessions!.save(shard.shardId, usedSnapshot(checked.snapshot)),
                    "lifecycle.sessionSaveFailed",
                    `Shard ${shard.shardId} could not mark its saved session as used, so it starts a new session`,
                )
                if (used === undefined) return
                shard.session = { id: checked.snapshot.sessionId, sequence: checked.snapshot.sequence }
                restoredSession = true
                log({
                    level: "info",
                    code: "lifecycle.sessionRestored",
                    message: `Shard ${shard.shardId} is resuming the session saved ${formatDuration(Date.now() - checked.snapshot.savedAt)} ago`,
                })
            })
        /** How long the process could do nothing shortly before the latest attempt ended, read as soon as it did */
        let blockedMs: number | undefined
        const freeze = () => (blockedMs === undefined ? {} : { blockedMs })
        /** Log the end of the shard's connection with the reason it stopped retrying */
        const logConnectionEnded = (failure: AttemptFailure, message: string, error: AttemptFailure["failure"]) =>
            log({
                level: "error",
                code: "lifecycle.connectionEnded",
                message,
                attempt: attempts,
                ...closeFields(failure),
                fields: { reason: failure.end, classification: failureClassification(failure), ...freeze() },
                error,
            })
        /** Update the session and the protocol failure count for an attempt that ended */
        const recordAttemptEnd = (failure: AttemptFailure) => {
            if (failure.resetSession) {
                shard.session = { id: undefined, sequence: null }
                log({
                    level: "warn",
                    code: "lifecycle.sessionReset",
                    message: `Shard ${shard.shardId}'s session can no longer be resumed, so its next connection starts a new session`,
                    fields: { reason: failure.end },
                })
            }
            if ((established || restoredSession) && nextHandshake(failure, shard.session) === "identify")
                host.newSession?.(shard.shardId)
            // A connection that stayed healthy between anomalies starts the count again
            if (
                connectedAt !== undefined &&
                stayedHealthy(connectedAt, disconnectedAt ?? now(), recovery.healthyResetMs)
            )
                protocolFailures = 0
            if (failure.end === "protocol") protocolFailures += 1
        }
        /** Stop when this failure allows no retry, logging why unless a larger plan replaces the shard. Returns whether it stopped */
        const stopRetrying = (failure: AttemptFailure, outcome: string, reported: AttemptFailure["failure"]) => {
            const protocolLimited = failure.retry && protocolFailures >= protocolFailureLimit
            if (
                failure.retry &&
                !protocolLimited &&
                (established || attempts - limitedDiscoveries < configuration.maxStartupAttempts)
            )
                return false
            shard.recovery = null
            // Automatic sharding answers sharding required with a larger plan, which the client logs itself
            const reshard =
                !failure.retry && closeFields(failure).closeCode === CloseCode.shardingRequired
                    ? host.reshard?.(shard.shardId)
                    : undefined
            if (reshard === true) return true
            logConnectionEnded(
                failure,
                `${outcome}. ${protocolLimited ? `The SDK stops retrying after ${protocolFailures} connections in a row ended with invalid gateway data` : failure.retry ? `The SDK stops retrying after ${attempts - limitedDiscoveries} attempts (connection.maxStartupAttempts)` : reshard === undefined ? "The SDK does not retry this failure" : `Automatic sharding does not move to a larger plan, because ${reshard}`}`,
                reported,
            )
            return true
        }
        /** Move an established shard into recovery, restarting the recovery sequence after a healthy connection */
        const enterRecovery = () => {
            host.setShardState(shard, "Recovering")
            if (
                connectedAt !== undefined &&
                stayedHealthy(connectedAt, disconnectedAt ?? now(), recovery.healthyResetMs)
            ) {
                recoveryStep = 0
                scheduleStep = undefined
            }
            connectedAt = undefined
        }
        while (true) {
            attempts += 1
            const phase = established ? "recovery" : "startup"
            let attemptStartedAt = now()
            const attemptOpenedAt = performance.now()
            shard.recovery = { phase, attempt: attempts, retryDelayMs: null }
            const budget = established ? recovery.attemptTimeoutMs : Math.max(0, deadline.at - now())
            const attempt = Effect.gen(function* () {
                let attemptDeadline = now() + budget
                const scope = yield* Effect.scope
                /**
                 * Leave the time since a clock reading, which the shard spent waiting for its turn, out of the attempt. A
                 * recovery attempt keeps its whole time limit, while startup stays bounded by the group's deadline, which
                 * has room for every turn the SDK spaces itself and can have moved while this shard waited
                 */
                const excludeWait = (since: number) => {
                    attemptStartedAt += now() - since
                    if (established) attemptDeadline += now() - since
                    else attemptDeadline = Math.max(attemptDeadline, deadline.at)
                }
                const takeTurn = Effect.gen(function* () {
                    const since = now()
                    const turn = yield* host.identifyTurn(shard.shardId).pipe(Scope.provide(scope))
                    excludeWait(since)
                    return turn
                })
                if (!url) {
                    const endpoint = yield* host.instance.resolve().pipe(
                        mapFailureCause(
                            failures(ConnectionError, RateLimitError, ClientClosedError),
                            (error) =>
                                new AttemptFailure(
                                    error instanceof ClientClosedError
                                        ? new ConnectionError("discovery", "closed")
                                        : error,
                                    retryableDiscovery(error),
                                ),
                        ),
                        withDeadline(budget, () => new AttemptFailure(new ConnectionTimeoutError(budget), true)),
                    )
                    url = gatewayUrl(endpoint.gateway, configuration.gateway.compress)
                    inviteBase = endpoint.invite
                    shard.gatewayUrl = url
                }
                if (!sessionsLoaded) yield* loadSession(url)
                const mode = resumableSession(shard.session) !== undefined ? "resume" : "identify"
                let turn: IdentifyTurn | undefined
                if (mode === "identify") {
                    // Fluxer closes a socket that sends no Identify within one heartbeat interval, 41 seconds, with 4003
                    // (fluxer_gateway/src/fluxer_gateway/gateway/socket.gleam:331-333, 1483-1485 at 6aa78b49), so the shard
                    // waits for its turn before it opens one. No attempt runs and no retry is scheduled meanwhile
                    shard.recovery = null
                    turn = yield* takeTurn
                    shard.recovery = { phase, attempt: attempts, retryDelayMs: null }
                }
                if (established) {
                    logger.count("reconnects")
                    emitObservation(logger, { type: "reconnect", shardId: shard.shardId })
                }
                log({
                    level: "debug",
                    code: "lifecycle.attempt",
                    message: `Shard ${shard.shardId} is connecting (${mode === "resume" ? "resuming its session" : "new session"})`,
                    attempt: attempts,
                    fields: { phase, mode },
                })
                return yield* runGatewaySession({
                    messageDecoder,
                    url,
                    compress: configuration.gateway.compress,
                    onPendingFrame: host.onPendingGatewayFrame,
                    token: configuration.token,
                    session: shard.session,
                    acceptingEvents: () => host.events.accepting,
                    timeoutMs: Math.max(0, attemptDeadline - now()),
                    // Only Identify can wait in Fluxer's session start queue, so only Identify extends the deadline
                    onIdentify: () => {
                        if (established) attemptDeadline += recovery.identifyWaitMs
                        else {
                            deadline.identifySent()
                            attemptDeadline = Math.max(attemptDeadline, deadline.at)
                        }
                        return Math.max(0, attemptDeadline - now())
                    },
                    onReady: (readyMode) => {
                        const connectedAtMs = now()
                        const outage = disconnectedAt === undefined ? undefined : connectedAtMs - disconnectedAt
                        if (readyMode === "resume") {
                            logger.count("resumes")
                            emitObservation(logger, {
                                type: "resume",
                                shardId: shard.shardId,
                                ...(outage === undefined ? {} : { outageMs: Math.round(outage) }),
                            })
                        } else if (outage !== undefined) {
                            emitObservation(logger, {
                                type: "newSession",
                                shardId: shard.shardId,
                                outageMs: Math.round(outage),
                            })
                        }
                        log({
                            level: "info",
                            code: "lifecycle.ready",
                            message:
                                readyMode === "resume"
                                    ? `Shard ${shard.shardId} resumed its session${outage === undefined ? "" : ` after ${formatDuration(outage)} offline`}`
                                    : `Shard ${shard.shardId} is ready${established ? " with a new session" : ""}`,
                            durationMs: Math.round(connectedAtMs - attemptStartedAt),
                            attempt: attempts,
                            fields: { mode: readyMode, shards: plan.totalShards },
                        })
                        if (readyMode === "resume") host.resumed?.(shard.shardId)
                        if (readyMode === "resume" && restoredSession) host.restored?.(shard.shardId)
                        restoredSession = false
                        established = true
                        connectedAt = connectedAtMs
                        disconnectedAt = undefined
                        shard.recovery = null
                        host.setShardState(shard, "Connected")
                        if (host.state() === "Connected") Deferred.doneUnsafe(startup, Effect.void)
                    },
                    // Runs on the socket's turn when READY is accepted, so the communities Fluxer sends right after it
                    // refill the caches this releases. REST reads stored or pending during an outage or before connecting
                    // may be stale, and a new session replays nothing
                    onSessionStart: () => {
                        shard.sessionEpoch = host.nextSessionEpoch()
                        host.newSession?.(shard.shardId)
                    },
                    onLatency: (latency) => {
                        shard.latency = latency
                    },
                    onRecovering: () => {
                        disconnectedAt ??= now()
                        host.setShardState(shard, "Recovering")
                    },
                    onDispatch: (event, message, bytes) => {
                        if (!host.events.accepting || (message as unknown) === skippedEventPlaceholder) {
                            host.events.offer(event, message, 0, shard.shardId, shard.sessionEpoch)
                            return
                        }
                        const previous = intake.event(event, message)
                        host.events.offer(event, message, bytes, shard.shardId, shard.sessionEpoch, previous)
                    },
                    onRaw: (t, s, d, bytes) => {
                        // READY is session control and never reaches the dispatch table, so its metadata and private channels are taken here
                        const readyEvent =
                            t === "READY" ? host.readyUser?.(d, shard.shardId, shard.sessionEpoch) : undefined
                        // Build raw payloads only when a raw subscriber exists. Raw bodies are not part of the SDK contract
                        if (host.events.hasSources("raw")) {
                            if (logger.enabled("trace", "events"))
                                logger.log({
                                    level: "trace",
                                    category: "events",
                                    code: "events.raw",
                                    message: `Delivering raw ${t} dispatch`,
                                    shardId: shard.shardId,
                                    fields: { dispatch: t, sequence: s, bytes },
                                })
                            // documented says whether GatewayDispatchPayloads types d, which checks nothing about d itself
                            const dispatch = {
                                shardId: shard.shardId,
                                t,
                                s,
                                d,
                                documented: documentedDispatchTypes.has(t),
                            }
                            host.events.offer(
                                "raw",
                                Object.freeze(dispatch) as RawDispatchEvent,
                                bytes,
                                shard.shardId,
                                shard.sessionEpoch,
                            )
                        }
                        if (readyEvent !== undefined && host.events.hasSources("shardReady")) {
                            host.events.offer("shardReady", readyEvent, bytes, shard.shardId, shard.sessionEpoch)
                        }
                    },
                    onGatewayError: (d, bytes) => {
                        const subscribed = host.events.hasSources("gatewayError")
                        // A refused voice.join has no caller to tell, so only the log can show it
                        const received =
                            host.events.hasApplicationSources("gatewayError") ||
                            host.reportsVoiceRefusal?.(shard.shardId, d, now()) === true
                        const code =
                            typeof d === "object" &&
                            d !== null &&
                            "code" in d &&
                            typeof d.code === "string" &&
                            /^[A-Z0-9_]{1,64}$/.test(d.code)
                                ? d.code
                                : null
                        if (logger.enabled(received ? "debug" : "warn", "gateway"))
                            logger.log({
                                level: received ? "debug" : "warn",
                                category: "gateway",
                                code: "gateway.gatewayError",
                                message: received
                                    ? `Delivering a Gateway Error frame${code ? ` with code ${code}` : ""}`
                                    : `Fluxer sent a Gateway Error frame${code ? ` with code ${code}` : ""}, which reports a refused voice join, and no gatewayError subscription receives it`,
                                shardId: shard.shardId,
                                fields: { code, bytes },
                            })
                        if (!subscribed) return
                        host.events.offer(
                            "gatewayError",
                            Object.freeze({ shardId: shard.shardId, d }) as GatewayErrorEvent,
                            bytes,
                            shard.shardId,
                            shard.sessionEpoch,
                        )
                    },
                    identifyFields: () => host.identifyFields(shard.shardId),
                    application: {
                        attach: (submit) => {
                            shard.submit = submit
                        },
                        detach: () => {
                            shard.submit = undefined
                        },
                    },
                    onGuild: intake.guild,
                    presence: {
                        attach: (send, members, mode) => host.presence.attach(send, members, mode, shard.shardId),
                        detach: () => host.presence.detach(shard.shardId),
                        guildCreate: (guildId) => host.presence.guildCreate(guildId),
                    },
                    counts: {
                        attach: (guilds, channels) => host.counts.attach(guilds, channels, shard.shardId),
                        detach: () => host.counts.detach(shard.shardId),
                        receiveGuildCounts: (value) => host.counts.receiveGuildCounts(value),
                        receiveChannelMemberCounts: (value) => host.counts.receiveChannelMemberCounts(value),
                    },
                    memberChunks: {
                        attach: (send) => host.memberChunks.attach(send, shard.shardId),
                        detach: () => host.memberChunks.detach(shard.shardId),
                        receive: (value, bytes) => host.memberChunks.receive(value, bytes),
                        rateLimited: (value) => host.memberChunks.rateLimited(value),
                    },
                    shard: plan.identifyShards ? [shard.shardId, plan.totalShards] : undefined,
                    identify: (send) =>
                        Effect.gen(function* () {
                            // A session that stopped being resumable after its socket opened still needs a turn
                            const held = (turn ??= yield* takeTurn)
                            const since = now()
                            yield* held.identify(() => {
                                excludeWait(since)
                                send()
                            })
                        }),
                    inviteBase,
                    observer: {
                        logger,
                        shardId: shard.shardId,
                        onMalformedDispatch: configuration.onMalformedDispatch,
                        invalidate: (type, body) => invalidateDispatch(host.caches, type, body),
                    },
                    sockets: host.sockets,
                    preserveSessionOnInterrupt: () => host.saveSessionOnClose(shard.shardId),
                })
            }).pipe(Effect.scoped)
            const result = yield* Effect.uninterruptibleMask((restore) =>
                Effect.exit(restore(attempt)).pipe(
                    Effect.flatMap((result) => {
                        // Translate even when caller interruption is pending, without exposing AttemptFailure
                        if (
                            Exit.isFailure(result) &&
                            (Cause.hasDies(result.cause) || Cause.hasInterrupts(result.cause))
                        ) {
                            const mapped = mapCause(
                                result.cause,
                                failures(AttemptFailure),
                                (failure) => failure.failure,
                            )
                            if (Cause.hasDies(result.cause))
                                log({
                                    level: "error",
                                    code: "lifecycle.connectionEnded",
                                    message: `Shard ${shard.shardId} stopped because of an unexpected SDK fault`,
                                    error: primaryFault(mapped),
                                    cause: mapped,
                                })
                            return Effect.failCause(mapped)
                        }
                        return Effect.succeed(result)
                    }),
                ),
            )
            if (Exit.isSuccess(result)) return yield* Effect.die(new Error("Gateway lifetime ended without an outcome"))
            const reason = result.cause.reasons.find((reason) => reason._tag === "Fail")
            if (reason?._tag !== "Fail") return yield* Effect.die(new Error("Gateway failure had no reason"))
            const failure = reason.error
            blockedMs = recentlyBlockedMs(attemptOpenedAt)
            const lost = established && connectedAt !== undefined
            const outcome = `Shard ${shard.shardId} ${lost ? "lost its connection" : "could not connect"}. ${attemptExplanation(failure)}`
            recordAttemptEnd(failure)
            // A discovery that Fluxer rate-limited with a wait is not a failed connection, so it does not use up
            // connection.maxStartupAttempts. The startup deadline still bounds how long startup waits
            if (!established && discoveryLimit(failure)) limitedDiscoveries += 1
            const reported =
                !established && failure.failure instanceof ConnectionTimeoutError
                    ? new ConnectionTimeoutError(deadline.timeoutMs)
                    : failure.failure
            if (stopRetrying(failure, outcome, reported)) return yield* Effect.fail(reported)
            if (established) enterRecovery()
            const requiredWait = failure.failure instanceof RateLimitError ? (failure.failure.retryAfterMs ?? 0) : 0
            let delay: number
            if (established && recovery.schedule) {
                // The native schedule decides each recovery delay from the failure, and its completion ends recovery
                const decided = yield* scheduledDelay(recovery.schedule, failure.failure)
                if (decided === undefined) {
                    shard.recovery = null
                    logConnectionEnded(
                        failure,
                        `${outcome}. The recovery schedule (connection.recovery.schedule) ended, so the SDK stops retrying`,
                        reported,
                    )
                    return yield* Effect.fail(reported)
                }
                delay = Math.max(decided, requiredWait)
            } else {
                const ceiling = established
                    ? backoffCeiling(recoveryStep++, recovery)
                    : backoffCeiling(Math.max(0, attempts - limitedDiscoveries - 1))
                delay = retryDelay(ceiling, yield* Random.next, requiredWait)
            }
            if (!established && delay >= deadline.at - now()) {
                const ended = requiredWait > 0 ? failure.failure : new ConnectionTimeoutError(deadline.timeoutMs)
                logConnectionEnded(
                    failure,
                    `${outcome}. The startup deadline of ${formatDuration(deadline.timeoutMs)} leaves no time for another attempt`,
                    ended,
                )
                return yield* Effect.fail(ended)
            }
            log({
                level: "warn",
                code: lost ? "lifecycle.connectionLost" : "lifecycle.retry",
                message: `${outcome}. ${nextAction(failure, shard.session, delay, { established, turns: plan.shardIds.length > 1 })}`,
                attempt: attempts,
                delayMs: Math.round(delay),
                ...closeFields(failure),
                fields: {
                    reason: failure.end,
                    classification: failureClassification(failure),
                    next: nextHandshake(failure, shard.session),
                    ...freeze(),
                },
            })
            shard.recovery = { phase: established ? "recovery" : "startup", attempt: attempts, retryDelayMs: delay }
            yield* Effect.sleep(delay)
        }
    })
}
