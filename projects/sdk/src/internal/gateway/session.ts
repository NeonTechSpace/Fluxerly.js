/**
 * One protocol-v1 gateway session with optional bidirectional zstd-stream compression: Socket lifetime, HELLO and
 * heartbeat, authentication, sequence tracking and the attempt outcome the client's recovery loop classifies.
 * Invariant: Readiness requires authentication and READY or RESUMED, not an open socket. The session owns its socket
 * for the calling scope and always awaits its closure, with bounded graceful closure, then forced termination, and
 * immediate termination for a pending handshake. Implements
 * [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import type { EventMap, EventName } from "#sdk/events"
import type { MessageCore } from "#sdk/messages"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Exit from "effect/Exit"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import type * as Redacted from "effect/Redacted"
import {
    AuthenticationError,
    ConnectionError,
    ConnectionTimeoutError,
    RateLimitError,
    type ConnectionFailure,
} from "#sdk/errors"
import { nowMs } from "../clock.js"
import { failingFieldPath } from "../decode/trace.js"
import { TransportError } from "../effect-failures.js"
import type { ClientLogger } from "../logging.js"
import type { GatewayMessageDecoder } from "../message-fields.js"
import type { CountGatewayOwner } from "../counts.js"
import type { MemberChunkOwner } from "../member-chunks.js"
import type { PresenceGatewayOwner } from "../presence.js"
import { closeCodeInfo, CloseCode, Opcode, opcodeName, resumePreservingCloseCode } from "../protocol/gateway.js"
import {
    defaultSocketFactory,
    SocketState,
    type GatewaySocket,
    type SocketData,
    type SocketFactory,
} from "../transport/index.js"
import { commandPacer, commandSender, gatewayCommands, type IdentifyFields, type SubmitFailure } from "./commands.js"
import { dispatchEvent, routeDispatch, type DispatchContext, type DispatchSinks } from "./dispatch-table.js"
import {
    decodeFrame,
    decodeJsonBuffer,
    maxGatewayMessageBytes,
    readDispatchEnvelope,
    readHello,
    readRateLimited,
    readReady,
    socketDataToBuffer,
    type Frame,
    type FrameRejection,
} from "./frames.js"
import { projectRateLimited, type DecodedGuildSnapshot } from "../subscription-events.js"
import { createZstdCodec, ZstdCodecError } from "./zstd.js"

/** Graceful WebSocket closure budget before the socket is terminated */
const gracefulCloseMs = 5_000

/** Resumable session state, shared across attempts of one shard and mutated by the session that owns it */
export interface Session {
    id: string | undefined
    /** Last sequence admitted for this session, shared by heartbeats, Resume and cache snapshots */
    sequence: number | null
    /** Paced send history persists across Resume attempts and is cleared before a fresh Identify */
    commandSentAt?: number[]
}

/** The session's ID and sequence when both are retained, so callers can resume or snapshot without assertions */
export function resumableSession(session: Session): { readonly id: string; readonly sequence: number } | undefined {
    return session.id !== undefined && session.sequence !== null
        ? { id: session.id, sequence: session.sequence }
        : undefined
}

/** Per-attempt socket lifecycle, making invalid phase combinations unrepresentable */
type SessionPhase =
    | { readonly kind: "awaitingHello" }
    | { readonly kind: "handshaking"; readonly mode: "identify" | "resume"; readonly intervalMs: number }
    | { readonly kind: "ready"; readonly mode: "identify" | "resume"; readonly intervalMs: number }
    | { readonly kind: "stopping" }

/** Why an attempt ended, for log records. The public failure keeps only reviewed facts */
export type AttemptEnd =
    | "closed"
    | "heartbeatTimeout"
    | "reconnectRequested"
    | "invalidSession"
    | "rateLimited"
    | "network"
    | "sendFailed"
    | "protocol"
    | "timeout"

/** Retry metadata is internal, not a promise that arbitrary consumer actions are repeatable */
export class AttemptFailure {
    readonly _tag = "AttemptFailure"
    constructor(
        readonly failure: ConnectionFailure,
        readonly retry: boolean,
        readonly resetSession = false,
        readonly end: AttemptEnd = "network",
        /** WebSocket close code when the attempt ended with a gateway closure */
        readonly closeCode?: number,
        /** The closure's reason text, cleaned and bounded by closeReasonText, for logs only */
        readonly closeReason?: string,
    ) {}
}

/** Most UTF-16 code units of a close reason kept for logs. A close frame carries at most 123 bytes of reason */
const maxCloseReasonLength = 123

/**
 * A close frame's reason as one line of log text, or undefined when there is none. Control and format characters
 * become spaces, so a reason cannot start a new log line or reorder the text around it. Retry policy never reads it
 */
export function closeReasonText(reason: unknown): string | undefined {
    const text =
        typeof reason === "string"
            ? reason
            : reason instanceof Uint8Array
              ? new TextDecoder().decode(reason)
              : undefined
    if (text === undefined) return undefined
    const clean = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()
    // oxlint-disable-next-line typescript/no-misused-spread -- keep whole code points when shortening
    const bounded = clean.length > maxCloseReasonLength ? [...clean].slice(0, maxCloseReasonLength).join("") : clean
    return bounded === "" ? undefined : bounded
}

/** Classify a gateway close through the reviewed close-code table. Unlisted codes enter recovery.
 * The resuming flag says whether the closed attempt was still resuming, which is when an identify action discards the session
 */
export function classifyClose(
    code: number,
    resuming: boolean,
    reason?: string,
    retryAfterMs: number | null = null,
): AttemptFailure {
    if (code === CloseCode.authenticationFailed)
        return new AttemptFailure(new AuthenticationError(), false, false, "closed", code, reason)
    const { action } = closeCodeInfo(code)
    if (action === "wait")
        return new AttemptFailure(new RateLimitError("gateway", retryAfterMs), true, false, "closed", code, reason)
    const permanent = action === "fatal"
    return new AttemptFailure(
        new ConnectionError("gateway", permanent ? "protocol" : "closed", code),
        !permanent,
        action === "identify" && resuming,
        "closed",
        code,
        reason,
    )
}

/** Logging and malformed-dispatch policy for one shard's gateway session */
export interface GatewayObserver {
    readonly logger: ClientLogger
    readonly shardId: number
    /** The skip policy drops a known dispatch that fails decoding, terminate ends the session as a protocol failure */
    readonly onMalformedDispatch: "skip" | "terminate"
    /** Invalidate cached observations that a skipped dispatch could have changed */
    readonly invalidate: (type: string, body: unknown) => void
}

/** Everything one gateway attempt needs. Callbacks run synchronously on the socket's event turn */
export interface GatewaySessionOptions<M extends MessageCore> {
    readonly messageDecoder: GatewayMessageDecoder<M>
    /** Complete gateway URL, including the protocol version and encoding query */
    readonly url: string
    readonly token: Redacted.Redacted<string>
    /** Resumed when it holds an ID and sequence, and updated by READY and each admitted dispatch */
    readonly session: Session
    /** Whether dispatches can still advance the Resume sequence and update gateway caches */
    readonly acceptingEvents?: () => boolean
    /** Budget for HELLO, authentication and READY or RESUMED together */
    readonly timeoutMs: number
    /**
     * Called when this session sends Identify, which Fluxer may hold in its session start queue. Returns the
     * milliseconds the attempt may still take from now, which replace the rest of timeoutMs when longer
     */
    readonly onIdentify?: (() => number) | undefined
    /** Called once when the session is ready, after request owners are attached */
    readonly onReady: (mode: "identify" | "resume") => void
    /**
     * Called when a new session's READY is accepted, before raw observers and before the socket's next frame. The
     * communities Fluxer sends after READY can arrive in the same read, so state the new session replaces is released here
     * rather than at onReady, which runs later and would discard them
     */
    readonly onSessionStart?: (() => void) | undefined
    /** Heartbeat round trip in milliseconds, or null when the session stops having a current measurement */
    readonly onLatency: (milliseconds: number | null) => void
    /** Called when a ready session ends with a retryable failure */
    readonly onRecovering: () => void
    /** Deliver one decoded event with the received byte length of its frame */
    readonly onDispatch: <K extends EventName>(event: K, message: EventMap<M>[K], bytes: number) => void
    /**
     * Observe every accepted dispatch before decoding, including READY, RESUMED, pre-READY RATE_LIMITED and types without a table entry.
     * Called after envelope, readiness and sequence validation, and before the dispatch updates caches or reaches
     * decoded-event subscribers
     */
    readonly onRaw?: ((type: string, sequence: number | null, body: unknown, bytes: number) => void) | undefined
    /**
     * Observe an opcode 12 Gateway Error frame with its unvalidated d and received byte length. Called in receive order
     * with the dispatches around it, and never for a frame that ended the attempt
     */
    readonly onGatewayError?: ((body: unknown, bytes: number) => void) | undefined
    /** Optional Identify fields, read each time this session sends Identify */
    readonly identifyFields?: (() => IdentifyFields) | undefined
    /** Lend the paced application command path to the client once ready, and withdraw it when the session ends */
    readonly application?:
        | {
              readonly attach: (
                  submit: (
                      op: number,
                      d: unknown,
                      sent?: () => void,
                      logApplication?: boolean,
                  ) => Effect.Effect<void, SubmitFailure>,
              ) => void
              readonly detach: () => void
          }
        | undefined
    /** Guild, channel and member cache intake for guild lifecycle, expression and member-decorated dispatches, when a guild, channel or message cache is enabled */
    readonly onGuild?: ((event: string, value: unknown, decoded?: DecodedGuildSnapshot) => void) | undefined
    readonly presence?: PresenceGatewayOwner | undefined
    readonly counts?: CountGatewayOwner | undefined
    readonly memberChunks?: Pick<MemberChunkOwner, "attach" | "detach" | "receive" | "rateLimited"> | undefined
    /** Shard ID and count sent with Identify and required in READY, when sharding is configured */
    readonly shard?: readonly [number, number] | undefined
    /**
     * Wait until a fresh Identify may go out, then send it. Resume is never paced. The attempt's time limit stands still
     * during the wait, which is short when the caller took the shard's turn before it opened the session
     */
    readonly identify?: ((send: () => void) => Effect.Effect<void, AttemptFailure>) | undefined
    /** Invite URL base from discovery, defaulting to the hosted instance */
    readonly inviteBase?: string | undefined
    readonly observer?: GatewayObserver | undefined
    /** Socket implementation, defaulting to the selected ws transport */
    readonly sockets?: SocketFactory | undefined
    /** Whether an interrupted attempt will save its session for a later client */
    readonly preserveSessionOnInterrupt?: (() => boolean) | undefined
    /** Bidirectional transport compression mode for this attempt */
    readonly compress?: "zstd-stream" | false | undefined
    /** Override for maximum decompressed frame size on zstd-stream attempts, defaulting to maxGatewayMessageBytes */
    readonly maxDecompressedBytes?: number | undefined
    /** Track asynchronous gateway frame work (such as zstd compression or decompression) while in flight */
    readonly onPendingFrame?: ((delta: 1 | -1) => void) | undefined
}

function closeSocket(socket: GatewaySocket, preserveSession: boolean) {
    return Effect.gen(function* () {
        if (socket.readyState === SocketState.closed) return
        const closed = Effect.callback<void>((resume) => {
            const onClose = () => resume(Effect.void)
            socket.once("close", onClose)
            if (socket.readyState === SocketState.closed) onClose()
            return Effect.sync(() => socket.off("close", onClose))
        })
        yield* Effect.sync(() => {
            if (socket.readyState === SocketState.connecting) socket.terminate()
            else socket.close(preserveSession ? resumePreservingCloseCode : CloseCode.normal)
        }).pipe(
            Effect.onExit((exit) =>
                exit._tag === "Failure"
                    ? Effect.sync(() => socket.terminate()).pipe(Effect.andThen(closed))
                    : Effect.void,
            ),
        )
        yield* closed.pipe(
            Effect.timeoutOrElse({
                duration: gracefulCloseMs,
                orElse: () =>
                    Effect.gen(function* () {
                        socket.terminate()
                        yield* closed
                    }),
            }),
        )
    })
}

/** Map a local ws receive rejection to its WebSocket close status, or null for other transport failures */
function localRejectionStatus(code: string | undefined): number | null {
    if (code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH" || code === "WS_ERR_UNSUPPORTED_DATA_PAYLOAD_LENGTH")
        return CloseCode.messageTooBig
    if (code === "WS_ERR_INVALID_UTF8") return CloseCode.invalidPayload
    return null
}

/** Run one session in the calling Effect scope. It fails with the AttemptFailure that ended it and never succeeds */
export const runGatewaySession = <M extends MessageCore>(options: GatewaySessionOptions<M>) =>
    Effect.scoped(
        Effect.gen(function* () {
            const {
                messageDecoder,
                url,
                token,
                session,
                acceptingEvents = () => true,
                timeoutMs,
                onReady,
                onSessionStart,
                onLatency,
                onRecovering,
                onDispatch,
                onGuild,
                presence,
                counts,
                memberChunks,
                shard,
                identify,
                onRaw,
                onGatewayError,
                identifyFields,
                application,
                inviteBase = "https://fluxer.gg",
                observer,
                sockets = defaultSocketFactory,
                compress = false,
                maxDecompressedBytes = maxGatewayMessageBytes,
                onPendingFrame,
            } = options
            const clock = yield* Clock.Clock
            const now = () => nowMs(clock)
            const hello = Deferred.makeUnsafe<number, AttemptFailure>()
            const ready = Deferred.makeUnsafe<void, AttemptFailure>()
            const ended = Deferred.makeUnsafe<never, AttemptFailure>()
            let phase: SessionPhase = { kind: "awaitingHello" }
            const isStopping = () => phase.kind === "stopping"
            // READY can share a read with a reconnect request before the client has attached its request owners
            let reportedReady = false
            // Validate wire order even when shutdown freezes the sequence acknowledged to Fluxer
            let receivedSequence = session.sequence
            let pendingHeartbeat: number | undefined
            let identifyRetryAfterMs: number | undefined
            let activeZstd: ReturnType<typeof createZstdCodec> | undefined
            const mode: "identify" | "resume" = resumableSession(session) !== undefined ? "resume" : "identify"
            const resuming = mode === "resume"
            const fail = (error: AttemptFailure) => {
                phase = { kind: "stopping" }
                activeZstd?.destroy()
                if (Deferred.doneUnsafe(ended, Effect.fail(error))) {
                    onLatency(null)
                    if (reportedReady && error.retry) onRecovering()
                }
            }
            const die = (defect: unknown) => {
                phase = { kind: "stopping" }
                activeZstd?.destroy()
                Deferred.doneUnsafe(ended, Effect.die(defect))
            }
            const logger = observer?.logger
            const shardId = observer?.shardId
            // Records go to the Effect logger of the fiber that runs the session, as the shard loop's own records do
            const context = yield* Effect.context<never>()
            /**
             * End the attempt for invalid data. A server anomaly retries with a new session, which the shard loop bounds.
             * A local policy, such as binary frames or onMalformedDispatch terminate, ends the shard instead
             */
            const protocolFailure = (
                rejection: Omit<FrameRejection, "rejected">,
                retry = true,
                status: number | null = null,
            ) => {
                logger?.count("protocolFailures")
                const details: Record<string, string | number> = { detail: rejection.detail }
                if (rejection.opcode !== undefined) details.opcode = rejection.opcode
                if (rejection.dispatch !== undefined) details.dispatch = rejection.dispatch
                if (rejection.field !== undefined) details.field = rejection.field
                fail(
                    new AttemptFailure(
                        new ConnectionError("gateway", "protocol", status, { details }),
                        retry,
                        retry,
                        "protocol",
                    ),
                )
            }
            const dispatchContext: DispatchContext = {
                messageDecoder,
                inviteBase,
                shardId: shardId ?? 0,
                totalShards: shard?.[1] ?? 1,
            }
            let frameBytes = 0
            const sinks: DispatchSinks = {
                emit: (event, value, bytes = frameBytes) =>
                    onDispatch(event, value as EventMap<M>[typeof event], bytes),
                guildCache: onGuild,
                presence,
                counts,
                memberChunks,
                get bytes() {
                    return frameBytes
                },
            }
            const socket = yield* Effect.acquireRelease(
                Effect.sync(() => {
                    const zstd = compress === "zstd-stream" ? createZstdCodec({ maxDecompressedBytes }) : undefined
                    activeZstd = zstd
                    let socket: GatewaySocket
                    try {
                        socket = sockets(url, {
                            perMessageDeflate: false,
                            followRedirects: false,
                            maxPayload: maxGatewayMessageBytes,
                        })
                    } catch (error) {
                        zstd?.destroy()
                        activeZstd = undefined
                        throw error
                    }
                    const send = commandSender({
                        socket,
                        logger,
                        context,
                        shardId,
                        stopping: () => phase.kind === "stopping",
                        failed: ({ error, retry = true, end = "sendFailed" }) =>
                            fail(new AttemptFailure(error, retry, false, end)),
                        zstd,
                        onPendingFrame,
                    })
                    const sentAt = (session.commandSentAt ??= [])
                    if (!resuming) sentAt.length = 0
                    const pacer = commandPacer({ send, now, logger, context, shardId, sentAt })
                    const commands = gatewayCommands(send, pacer.send, {
                        token,
                        session,
                        resuming,
                        shard,
                        identify: identifyFields,
                    })
                    const heartbeat = () => {
                        // Server requests must be answered even while a previous ACK is pending
                        pendingHeartbeat ??= now()
                        send(Opcode.heartbeat, session.sequence)
                    }
                    const malformed = (
                        type: string,
                        body: unknown,
                        sequence: number,
                        decode: (body: unknown) => unknown,
                    ) => {
                        const field = failingFieldPath(decode, body)
                        if (!observer || observer.onMalformedDispatch === "terminate")
                            return protocolFailure(
                                {
                                    detail: "a dispatch did not match the expected shape",
                                    opcode: Opcode.dispatch,
                                    dispatch: type,
                                    ...(field === undefined ? {} : { field }),
                                },
                                false,
                            )
                        observer.logger.count("protocolFailures")
                        const accepting = acceptingEvents()
                        const cacheAction = accepting ? ", and cache entries it could have changed were cleared" : ""
                        observer.logger.drop(
                            { event: "malformed", eventName: dispatchEvent(type) },
                            {
                                level: "warn",
                                category: "gateway",
                                code: "gateway.dispatchRejected",
                                message: `Skipped a ${type} dispatch because its data did not match the expected shape${field === undefined ? "" : ` at ${field}`}. Handlers do not receive it${cacheAction}`,
                                shardId,
                                fields: { dispatch: type, field: field ?? null, sequence },
                            },
                            context,
                        )
                        if (accepting) observer.invalidate(type, body)
                    }
                    const recordIdentifyRateLimit = (
                        envelope: Exclude<ReturnType<typeof readDispatchEnvelope>, FrameRejection>,
                        body: unknown,
                        bytes: number,
                    ) => {
                        if (phase.kind !== "handshaking" || phase.mode !== "identify")
                            return protocolFailure({
                                detail: "received a dispatch without a valid sequence and type",
                                opcode: Opcode.dispatch,
                                dispatch: envelope.type,
                                field: "s",
                            })
                        const notice = envelope.sequence === null ? envelope.rateLimit : readRateLimited(body)
                        if (notice.rejected) return protocolFailure(notice)
                        if (notice.opcode !== Opcode.identify)
                            return protocolFailure({
                                detail: "received a dispatch before READY",
                                opcode: Opcode.dispatch,
                                dispatch: envelope.type,
                                field: "d.opcode",
                            })
                        // Fluxer sends RATE_LIMITED (opcode 2, no s) right before closing with 4008 when a bot
                        // shard exceeds 6 session starts in 60 seconds (fluxer_gateway/src/fluxer_gateway/gateway/start_limit.gleam
                        // and fluxer_gateway/src/fluxer_gateway/gateway/socket.gleam:722-737 at 303b2e97)
                        identifyRetryAfterMs =
                            identifyRetryAfterMs === undefined
                                ? notice.retryAfterMs
                                : Math.max(identifyRetryAfterMs, notice.retryAfterMs)
                        onRaw?.(envelope.type, envelope.sequence, body, bytes)
                        if (logger?.enabled("debug", "gateway"))
                            logger.log(
                                {
                                    level: "debug",
                                    category: "gateway",
                                    code: "gateway.dispatch",
                                    message: `Received ${envelope.type}`,
                                    shardId,
                                    fields: {
                                        dispatch: envelope.type,
                                        sequence: envelope.sequence,
                                        bytes,
                                        opcode: notice.opcode,
                                        retryAfterMs: notice.retryAfterMs,
                                    },
                                },
                                context,
                            )
                        const projected = projectRateLimited(notice, shardId ?? 0)
                        if (projected !== undefined) onDispatch("rateLimited", projected, bytes)
                    }
                    const dispatch = (payload: Readonly<Record<string, unknown>>, body: unknown, bytes: number) => {
                        if (phase.kind === "stopping") return
                        const envelope = readDispatchEnvelope(payload, phase.kind !== "awaitingHello")
                        if (envelope.rejected) return protocolFailure(envelope)
                        if (phase.kind === "awaitingHello") return
                        if (
                            envelope.sequence === null ||
                            (envelope.type === "RATE_LIMITED" && phase.mode !== "resume" && phase.kind !== "ready")
                        ) {
                            recordIdentifyRateLimit(envelope, body, bytes)
                            return
                        }
                        const { type, sequence } = envelope
                        if (type === "READY") {
                            const sessionId = readReady(body, {
                                receivedReady: phase.kind === "ready",
                                resuming: phase.mode === "resume",
                                shard,
                            })
                            if (typeof sessionId !== "string") return protocolFailure(sessionId)
                            session.id = sessionId
                            identifyRetryAfterMs = undefined
                            phase = { kind: "ready", mode: phase.mode, intervalMs: phase.intervalMs }
                        } else if (type === "RESUMED") {
                            if (phase.mode !== "resume" || phase.kind === "ready")
                                return protocolFailure({
                                    detail: "received an unexpected RESUMED",
                                    opcode: Opcode.dispatch,
                                    dispatch: "RESUMED",
                                })
                            phase = { kind: "ready", mode: phase.mode, intervalMs: phase.intervalMs }
                        } else if (phase.mode !== "resume" && phase.kind !== "ready")
                            return protocolFailure({
                                detail: "received a dispatch before READY",
                                opcode: Opcode.dispatch,
                                dispatch: type,
                            })
                        if (receivedSequence !== null && sequence < receivedSequence)
                            return protocolFailure({
                                detail: "the dispatch sequence went backwards",
                                opcode: Opcode.dispatch,
                                dispatch: type,
                                field: "s",
                            })
                        receivedSequence = sequence
                        // Heartbeats discard retained dispatches through the acknowledged sequence. READY starts
                        // a fresh session, but RESUMED can follow replay refused during a drain, so keep its cursor
                        const accepting = acceptingEvents()
                        if (accepting || type === "READY") session.sequence = sequence
                        if (type === "READY") onSessionStart?.()
                        onRaw?.(type, sequence, body, bytes)
                        if (logger?.enabled("debug", "gateway"))
                            logger.log(
                                {
                                    level: "debug",
                                    category: "gateway",
                                    code: "gateway.dispatch",
                                    message: `Received ${type}`,
                                    shardId,
                                    fields: { dispatch: type, sequence, bytes },
                                },
                                context,
                            )
                        if (type === "READY" || type === "RESUMED") {
                            Deferred.doneUnsafe(ready, Effect.void)
                            return
                        }
                        frameBytes = bytes
                        // Still decode for refusal accounting and outstanding gateway requests. A refused dispatch
                        // cannot update raw guild caches or start presence work ahead of a possible replay
                        const result = routeDispatch(
                            type,
                            body,
                            dispatchContext,
                            accepting ? sinks : { ...sinks, guildCache: undefined, presence: undefined },
                        )
                        if (result.kind === "malformed") malformed(type, body, sequence, result.decode)
                        else if (result.kind === "unknown")
                            logger?.drop(
                                "unknownDispatches",
                                {
                                    level: "debug",
                                    category: "gateway",
                                    code: "gateway.unknownDispatch",
                                    message: `Ignored dispatch type ${type}, which this SDK version does not handle`,
                                    shardId,
                                    fields: { dispatch: type },
                                },
                                context,
                            )
                    }
                    const processFrame = (frame: Frame | FrameRejection, unexpectedBinary = false) => {
                        if (phase.kind === "stopping") return
                        // Invalid JSON and missing opcodes retry with a fresh session in both transport modes.
                        // Local UTF-8 and frame type rejections remain terminal
                        if (frame.rejected)
                            return protocolFailure(
                                frame,
                                !unexpectedBinary && !frame.invalidUtf8,
                                frame.invalidUtf8 ? CloseCode.invalidPayload : null,
                            )
                        const { op, body, bytes, payload } = frame
                        if (logger?.enabled("trace", "gateway"))
                            logger.log(
                                {
                                    level: "trace",
                                    category: "gateway",
                                    code: "gateway.receive",
                                    message: `Received opcode ${op} (${opcodeName(op) ?? "UNKNOWN"})`,
                                    shardId,
                                    fields: { opcode: op, bytes },
                                },
                                context,
                            )
                        logger?.payload(
                            "gateway",
                            "gateway.payloadReceived",
                            `Received opcode ${op} payload`,
                            payload,
                            {
                                shardId,
                            },
                            context,
                        )
                        switch (op) {
                            case Opcode.hello: {
                                const interval = readHello(body, phase.kind !== "awaitingHello")
                                if (typeof interval !== "number") return protocolFailure(interval)
                                phase = { kind: "handshaking", mode, intervalMs: interval }
                                Deferred.doneUnsafe(hello, Effect.succeed(interval))
                                break
                            }
                            case Opcode.dispatch:
                                dispatch(payload, body, bytes)
                                break
                            case Opcode.heartbeat:
                                heartbeat()
                                break
                            case Opcode.heartbeatAck:
                                if (pendingHeartbeat !== undefined) {
                                    const latency = Math.max(0, now() - pendingHeartbeat)
                                    onLatency(latency)
                                    pendingHeartbeat = undefined
                                    if (logger?.enabled("trace", "gateway"))
                                        logger.log(
                                            {
                                                level: "trace",
                                                category: "gateway",
                                                code: "gateway.heartbeatAck",
                                                message: "Heartbeat acknowledged",
                                                shardId,
                                                durationMs: latency,
                                            },
                                            context,
                                        )
                                }
                                break
                            case Opcode.reconnect:
                                fail(
                                    new AttemptFailure(
                                        new ConnectionError("gateway", "closed", null, {
                                            details: { detail: "the gateway requested a reconnect" },
                                        }),
                                        true,
                                        false,
                                        "reconnectRequested",
                                    ),
                                )
                                break
                            case Opcode.invalidSession:
                                // Fluxer never sends d: true (opcodes-and-close-codes.md in fluxerapp/fluxer fluxer_docs)
                                if (body !== false)
                                    return protocolFailure(
                                        {
                                            detail: "received INVALID_SESSION with a resumable flag this SDK does not support",
                                            opcode: Opcode.invalidSession,
                                            field: "d",
                                        },
                                        false,
                                    )
                                fail(
                                    new AttemptFailure(
                                        new ConnectionError("gateway", "closed", null, {
                                            details: { detail: "the gateway invalidated the session" },
                                        }),
                                        true,
                                        true,
                                        "invalidSession",
                                    ),
                                )
                                break
                            case Opcode.gatewayError:
                                // A refused voice join, sent with no sequence and leaving the connection open.
                                // Fluxer's opcodes-and-close-codes.md still lists only three codes, while the gateway
                                // source (fluxer_gateway/src/fluxer_gateway/voice/p2p.gleam:122-137 at 75781bf9) sends
                                // eleven distinct voice refusal codes. Every frame passes through unvalidated
                                onGatewayError?.(body, bytes)
                                break
                            default:
                                // Unknown server opcodes do not force a reconnect
                                logger?.drop(
                                    "unknownOpcodes",
                                    {
                                        level: "debug",
                                        category: "gateway",
                                        code: "gateway.unknownOpcode",
                                        message: `Ignored opcode ${op}, which this SDK version does not handle`,
                                        shardId,
                                        fields: { opcode: op },
                                    },
                                    context,
                                )
                        }
                    }
                    let inbound: Promise<void> = Promise.resolve()
                    let pendingInbound = 0
                    let inputEnded = false
                    const onMessage = (data: SocketData, binary: boolean) => {
                        if (isStopping() || inputEnded) return
                        if (!zstd) {
                            try {
                                processFrame(decodeFrame(data, binary), binary)
                            } catch (defect) {
                                die(defect)
                            }
                            return
                        }
                        if (!binary) {
                            protocolFailure(
                                { detail: "received a text frame on a zstd-stream gateway connection" },
                                false,
                            )
                            return
                        }
                        const wire = socketDataToBuffer(data)
                        // Serialize inbound decompression strictly FIFO so persistent zstd stream chunks never interleave
                        pendingInbound += 1
                        onPendingFrame?.(1)
                        inbound = inbound.then(async () => {
                            try {
                                if (isStopping()) return
                                const decompressed = await zstd.decompress(wire)
                                if (isStopping()) return
                                processFrame(decodeJsonBuffer(decompressed))
                            } catch (error) {
                                if (isStopping()) return
                                if (error instanceof ZstdCodecError) {
                                    if (error.reason === "destroyed") return
                                    if (error.reason === "tooLarge") {
                                        logger?.count("protocolFailures")
                                        fail(
                                            new AttemptFailure(
                                                new ConnectionError("gateway", "protocol", CloseCode.messageTooBig, {
                                                    details: {
                                                        detail: "a decompressed gateway frame exceeded the maximum allowed size",
                                                    },
                                                }),
                                                false,
                                                false,
                                                "protocol",
                                            ),
                                        )
                                        return
                                    }
                                    protocolFailure({ detail: "received a corrupt zstd-stream frame" }, false)
                                    return
                                }
                                die(error)
                            } finally {
                                pendingInbound -= 1
                                onPendingFrame?.(-1)
                            }
                        })
                    }
                    const finalizeError = (error: Error & { code?: string }, status: number | null) => {
                        if (phase.kind === "stopping") return
                        if (status === null && identifyRetryAfterMs !== undefined && phase.kind !== "ready") {
                            fail(
                                new AttemptFailure(
                                    new RateLimitError("gateway", identifyRetryAfterMs),
                                    true,
                                    false,
                                    "network",
                                ),
                            )
                            return
                        }
                        const transportCode =
                            typeof error.code === "string" && /^[A-Z0-9_]{1,64}$/.test(error.code)
                                ? error.code
                                : undefined
                        // Retrying a local receive rejection can replay the same rejected message indefinitely
                        fail(
                            new AttemptFailure(
                                new ConnectionError("gateway", status === null ? "network" : "protocol", status, {
                                    cause: new TransportError(error, "gateway connection"),
                                    details: {
                                        detail:
                                            status === null
                                                ? "the WebSocket transport failed"
                                                : "a received frame was rejected locally",
                                        ...(transportCode === undefined ? {} : { transportCode }),
                                    },
                                }),
                                status === null,
                                false,
                                status === null ? "network" : "protocol",
                            ),
                        )
                    }
                    const finalizeClose = (code: number, reason?: Uint8Array | string) => {
                        if (phase.kind === "stopping") return
                        const text = closeReasonText(reason)
                        if (identifyRetryAfterMs !== undefined && phase.kind !== "ready") {
                            const classified = classifyClose(code, resuming, text, identifyRetryAfterMs)
                            // Honor the wait from a pre-READY RATE_LIMITED notice on 4008 and on any non-fatal drop
                            // that replaces it before the close frame arrives
                            if (code === CloseCode.rateLimited || classified.retry) {
                                fail(
                                    new AttemptFailure(
                                        new RateLimitError("gateway", identifyRetryAfterMs),
                                        true,
                                        false,
                                        "closed",
                                        code,
                                        text,
                                    ),
                                )
                                return
                            }
                        }
                        // Fluxer closes an unauthenticated socket with 4003 when no Identify or Resume arrives within
                        // one heartbeat interval (fluxer_gateway/src/fluxer_gateway/gateway/socket.gleam:1483-1485 at
                        // 6aa78b49). Before READY or RESUMED this SDK never sends session commands, so any 4003 before
                        // readiness, including one crossing an in-flight Identify or Resume, is a transient close rather
                        // than a permanent protocol error and preserves Resume state
                        if (code === CloseCode.notAuthenticated && phase.kind !== "ready") {
                            fail(
                                new AttemptFailure(
                                    new ConnectionError("gateway", "closed", code),
                                    true,
                                    false,
                                    "closed",
                                    code,
                                    text,
                                ),
                            )
                            return
                        }
                        fail(classifyClose(code, resuming && phase.kind !== "ready", text))
                    }
                    // A reset can follow a compressed RATE_LIMITED notice on the same turn. Preserve wire order
                    // and let only the first transport event end the attempt, even if error also triggers close
                    const afterInbound = (finalize: () => void) => {
                        if (isStopping() || inputEnded) return
                        inputEnded = true
                        if (pendingInbound > 0) inbound = inbound.then(finalize)
                        else finalize()
                    }
                    const onError = (error: Error & { code?: string }) => {
                        const status = localRejectionStatus(error.code)
                        // Local receive rejections must stay terminal even if a buffered frame requests recovery
                        if (status !== null) return finalizeError(error, status)
                        afterInbound(() => finalizeError(error, null))
                    }
                    const onClose = (code: number, reason?: Uint8Array | string) =>
                        afterInbound(() => finalizeClose(code, reason))
                    socket.on("message", onMessage)
                    socket.on("error", onError)
                    socket.on("close", onClose)
                    return {
                        socket,
                        zstd,
                        heartbeat,
                        commands,
                        pacer,
                        detach: () => {
                            socket.off("message", onMessage)
                            socket.off("error", onError)
                            socket.off("close", onClose)
                        },
                    }
                }),
                (transport, exit) =>
                    Effect.gen(function* () {
                        phase = { kind: "stopping" }
                        transport.zstd?.destroy()
                        transport.pacer.close()
                        onLatency(null)
                        const retrying =
                            Exit.isFailure(exit) &&
                            exit.cause.reasons.some(
                                (reason) =>
                                    reason._tag === "Fail" &&
                                    reason.error instanceof AttemptFailure &&
                                    reason.error.retry &&
                                    !reason.error.resetSession,
                            )
                        const saving =
                            Exit.isFailure(exit) &&
                            Cause.hasInterruptsOnly(exit.cause) &&
                            options.preserveSessionOnInterrupt?.() === true
                        const preserveSession = resumableSession(session) !== undefined && (retrying || saving)
                        yield* closeSocket(transport.socket, preserveSession).pipe(
                            Effect.ensuring(Effect.sync(transport.detach)),
                        )
                    }),
            )
            yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                    application?.detach()
                    presence?.detach()
                    counts?.detach()
                    memberChunks?.detach()
                }),
            )
            const { commands, pacer } = socket
            yield* Effect.forkScoped(pacer.run)
            // Sending Identify can move the deadline, so the timer sleeps until the current deadline and checks again
            let startupDeadline = now() + timeoutMs
            let startupBudget = timeoutMs
            /** What was left of the time limit when the wait to send Identify began, while that wait lasts */
            let heldRemaining: number | undefined
            const remainingMs = () => heldRemaining ?? startupDeadline - now()
            const startup = Effect.gen(function* () {
                const interval = yield* Deferred.await(hello)
                yield* Effect.forkScoped(
                    Effect.gen(function* () {
                        let nextBeat = now() + interval
                        while (!isStopping()) {
                            // A server-requested heartbeat between ticks has its own ACK deadline. Checking it
                            // must neither postpone recovery by a full tick nor move the regular cadence
                            const wakeAt =
                                pendingHeartbeat === undefined
                                    ? nextBeat
                                    : Math.min(nextBeat, pendingHeartbeat + interval)
                            const delay = wakeAt - now()
                            if (delay > 0) yield* Effect.sleep(Math.ceil(delay))
                            if (isStopping()) return
                            const time = now()
                            if (pendingHeartbeat !== undefined && time - pendingHeartbeat >= interval) {
                                fail(
                                    new AttemptFailure(
                                        new ConnectionError("gateway", "network", null, {
                                            details: { detail: "the heartbeat acknowledgement timed out" },
                                        }),
                                        true,
                                        false,
                                        "heartbeatTimeout",
                                    ),
                                )
                                return
                            }
                            if (time >= nextBeat) {
                                nextBeat = time + interval
                                if (pendingHeartbeat === undefined) socket.heartbeat()
                            }
                        }
                    }),
                )
                const authenticate = () => {
                    if (heldRemaining !== undefined) {
                        startupDeadline = now() + heldRemaining
                        heldRemaining = undefined
                    }
                    commands.authenticate()
                    const remaining = resuming ? undefined : options.onIdentify?.()
                    if (remaining !== undefined && now() + remaining > startupDeadline) {
                        startupBudget += now() + remaining - startupDeadline
                        startupDeadline = now() + remaining
                    }
                }
                if (!resuming && identify) {
                    heldRemaining = remainingMs()
                    yield* identify(authenticate)
                } else authenticate()
                yield* Deferred.await(ready)
            }).pipe(
                Effect.withSpan("fluxerly.gateway.connect", {
                    attributes: {
                        "fluxerly.mode": resuming ? "resume" : "identify",
                        ...(shardId === undefined ? {} : { "fluxerly.shard": shardId }),
                    },
                }),
            )
            const expiry: Effect.Effect<never, AttemptFailure> = Effect.gen(function* () {
                while (true) {
                    const remaining = remainingMs()
                    if (remaining <= 0)
                        return yield* Effect.fail(
                            identifyRetryAfterMs !== undefined
                                ? new AttemptFailure(
                                      new RateLimitError("gateway", identifyRetryAfterMs),
                                      true,
                                      false,
                                      "rateLimited",
                                  )
                                : new AttemptFailure(new ConnectionTimeoutError(startupBudget), true, false, "timeout"),
                        )
                    yield* Effect.sleep(remaining)
                }
            })
            yield* Effect.raceFirst(Effect.raceFirst(startup, expiry), Deferred.await(ended))
            if (isStopping()) return yield* Deferred.await(ended)
            presence?.attach(commands.presence, commands.memberSubscriptions, resuming ? "resume" : "identify")
            counts?.attach(commands.guildCounts, commands.channelMemberCounts)
            memberChunks?.attach(commands.memberChunks)
            application?.attach(pacer.submit)
            if (isStopping()) return yield* Deferred.await(ended)
            reportedReady = true
            onReady(resuming ? "resume" : "identify")
            return yield* Deferred.await(ended)
        }),
    )
