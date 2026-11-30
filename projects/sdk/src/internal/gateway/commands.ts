/**
 * Outbound gateway commands: The one send path for heartbeat, Identify, Resume, presence, request commands and
 * application commands from gateway.send.
 * Invariant: A command is sent only on an open socket while the session is running, every send failure ends the attempt
 * as a retryable send failure, and credentials never reach log records because payload logging masks them.
 * Pacing: Session control (heartbeat, Identify and Resume) is sent immediately and never waits behind other commands.
 * Every other command shares one per-session budget of applicationCommandBudget sends in any rolling
 * commandWindowMs window, retained across Resume and reset for Identify, sent in submission order. Fluxer accepts 600 client payloads per WebSocket in a rolling
 * 60-second window and 600 per session in each fixed 60-second bucket, and exceeding either closes with 4008, so the
 * remaining 100 payloads stay reserved for control commands, which the budget does not count.
 * Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import { platform } from "node:os"
import type * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { ConnectionError } from "#sdk/errors"
import { TransportError } from "../effect-failures.js"
import type { ClientLogger } from "../logging.js"
import type { GatewayPresenceMemberSubscriptions, GatewayPresenceUpdate } from "../presence.js"
import { Opcode, opcodeName } from "../protocol/gateway.js"
import { SocketState, type GatewaySocket } from "../transport/index.js"
import type { Session } from "./session.js"

/** Paced sends one session may make in any rolling commandWindowMs window, leaving 100 of Fluxer's 600 for control */
const applicationCommandBudget = 500
/** Length of the rolling pacing window in milliseconds, matching Fluxer's per-socket window */
const commandWindowMs = 60_000
/** Most gateway.send commands one socket holds while they wait for the pacing budget */
const maxPendingApplicationCommands = 500

/** Send one command. Failures are reported through the session, never thrown. Returns whether the socket took the frame */
export type SendCommand = (op: number, d: unknown) => boolean

/** A failed send, reported with the transport failure as its cause when one exists */
export interface SendFailure {
    readonly error: ConnectionError
}

/** Build the session's send path over one socket */
export function commandSender(options: {
    readonly socket: GatewaySocket
    readonly logger: ClientLogger | undefined
    /** The services of the fiber that runs the session, whose Effect logger receives native records */
    readonly context?: Context.Context<never> | undefined
    readonly shardId: number | undefined
    /** True once the session started closing, after which sends are skipped */
    readonly stopping: () => boolean
    /** End the attempt as a retryable send failure */
    readonly failed: (failure: SendFailure) => void
}): SendCommand {
    const { socket, logger, context, shardId, stopping, failed } = options
    return (op, d) => {
        if (stopping()) return false
        if (socket.readyState !== SocketState.open) {
            failed({
                error: new ConnectionError("gateway", "network", null, {
                    details: { detail: "the socket was not open for a gateway command" },
                }),
            })
            return false
        }
        if (logger?.enabled("trace", "gateway"))
            logger.log(
                {
                    level: "trace",
                    category: "gateway",
                    code: "gateway.send",
                    message: `Sent opcode ${op} (${opcodeName(op) ?? "UNKNOWN"})`,
                    shardId,
                    fields: { opcode: op },
                },
                context,
            )
        logger?.payload("gateway", "gateway.payloadSent", `Sent opcode ${op} payload`, { op, d }, { shardId }, context)
        socket.send(JSON.stringify({ op, d }), (error) => {
            if (error && !stopping())
                failed({
                    error: new ConnectionError("gateway", "network", null, {
                        cause: new TransportError(error, "gateway send"),
                        details: { detail: "sending a gateway command failed" },
                    }),
                })
        })
        return true
    }
}

/** Why a gateway.send submission could not be handed to the socket */
export type SubmitFailure = "closed" | "busy"

/** Selects a SubmitFailure, for mapping it to the public error */
export const isSubmitFailure = (value: unknown): value is SubmitFailure => value === "closed" || value === "busy"

/** Most internal commands one socket holds while they wait for the pacing budget */
const maxPendingInternalCommands = 500

/** Ownership of one internal command until transmission. Operations after transmission are no-ops */
export interface QueuedCommand {
    readonly cancel: () => void
    readonly replace: (d: unknown, settled: (sent: boolean) => void) => void
}

/** Synchronous test transports need no queued-command handle */
export type InternalSubmission = QueuedCommand | SubmitFailure | void
export type PacedSend = (op: number, d: unknown, settled?: (sent: boolean) => void) => InternalSubmission

/** One socket's paced path for every command except session control */
export interface CommandPacer {
    /** Send now or queue within the bounded internal budget. The owner may withdraw or replace unsent work */
    readonly send: PacedSend
    /**
     * Queue one application gateway command. Succeeds once the socket took the frame, and calls sent at that moment,
     * even if the caller is interrupted before it resumes. Interruption withdraws an unsent command. Set logApplication
     * to false for typed SDK commands such as client.voice that do not emit the gateway.commandSent debug record
     */
    readonly submit: (
        op: number,
        d: unknown,
        sent?: () => void,
        logApplication?: boolean,
    ) => Effect.Effect<void, SubmitFailure>
    /** Background loop that sends queued commands as the rolling budget frees. Fork it in the session scope */
    readonly run: Effect.Effect<never>
    /** Stop accepting commands and abandon queued ones, failing waiting submissions with closed */
    readonly close: () => void
}

interface PendingCommand {
    readonly op: number
    d: unknown
    settled: ((sent: boolean) => void) | undefined
    readonly application: boolean
    readonly logApplication: boolean
    pending: boolean
}

/** Build the rolling-window pacer over a socket's send path */
export function commandPacer(options: {
    readonly send: SendCommand
    /** Monotonic milliseconds from the session's Clock */
    readonly now: () => number
    readonly logger: ClientLogger | undefined
    /** The services of the fiber that runs the session, whose Effect logger receives native records */
    readonly context?: Context.Context<never> | undefined
    readonly shardId: number | undefined
    /** Send history owned by the resumable session, not the socket attempt */
    readonly sentAt?: number[]
    readonly budget?: number
    readonly windowMs?: number
}): CommandPacer {
    const {
        send,
        now,
        logger,
        context,
        shardId,
        sentAt = [],
        budget = applicationCommandBudget,
        windowMs = commandWindowMs,
    } = options
    const queue: PendingCommand[] = []
    let pendingApplication = 0
    let pendingInternal = 0
    let closed = false
    let wake = Deferred.makeUnsafe<void>()
    const prune = (time: number) => {
        while (sentAt.length > 0 && sentAt[0]! <= time - windowMs) sentAt.shift()
    }
    const release = (item: PendingCommand) => {
        if (!item.pending) return
        item.pending = false
        if (item.application) pendingApplication -= 1
        else pendingInternal -= 1
    }
    const cancel = (item: PendingCommand) => {
        if (!item.pending) return
        const index = queue.indexOf(item)
        if (index !== -1) queue.splice(index, 1)
        release(item)
        // Dropping payloads immediately keeps cancelled requests out of queue memory while the loop sleeps
        item.d = undefined
        item.settled = undefined
    }
    const dispatch = (item: PendingCommand) => {
        release(item)
        const sent = send(item.op, item.d)
        if (sent) sentAt.push(now())
        if (sent && item.logApplication)
            logger?.log(
                {
                    level: "debug",
                    category: "gateway",
                    code: "gateway.commandSent",
                    message: `Sent a gateway.send command with opcode ${item.op} (${opcodeName(item.op) ?? "UNKNOWN"})`,
                    shardId,
                    fields: { opcode: item.op },
                },
                context,
            )
        item.settled?.(sent)
    }
    const enqueue = (item: PendingCommand) => {
        if (item.application) pendingApplication += 1
        else pendingInternal += 1
        if (queue.length === 0) {
            prune(now())
            if (sentAt.length < budget) return dispatch(item)
        }
        queue.push(item)
        Deferred.doneUnsafe(wake, Effect.void)
    }
    const run = Effect.gen(function* () {
        while (true) {
            yield* Deferred.await(wake)
            wake = Deferred.makeUnsafe<void>()
            while (queue.length > 0 && !closed) {
                const time = now()
                prune(time)
                if (sentAt.length >= budget) {
                    yield* Effect.sleep(Math.max(1, sentAt[0]! + windowMs - time))
                    continue
                }
                dispatch(queue.shift()!)
            }
        }
    })
    return {
        send: (op, d, settled) => {
            if (closed) return "closed"
            if (pendingInternal >= maxPendingInternalCommands) return "busy"
            const item: PendingCommand = { op, d, settled, application: false, logApplication: false, pending: true }
            enqueue(item)
            return {
                cancel: () => cancel(item),
                replace: (d: unknown, settled: (sent: boolean) => void) => {
                    if (!item.pending) return
                    item.d = d
                    item.settled = settled
                },
            }
        },
        submit: (op, d, sent, logApplication = true) =>
            Effect.suspend(() => {
                if (closed) return Effect.fail("closed" as const)
                if (pendingApplication >= maxPendingApplicationCommands) return Effect.fail("busy" as const)
                const done = Deferred.makeUnsafe<boolean>()
                const item: PendingCommand = {
                    op,
                    d,
                    settled: (taken) => {
                        if (taken) sent?.()
                        Deferred.doneUnsafe(done, Effect.succeed(taken))
                    },
                    application: true,
                    logApplication,
                    pending: true,
                }
                enqueue(item)
                return Deferred.await(done).pipe(
                    Effect.onInterrupt(() => Effect.sync(() => cancel(item))),
                    Effect.flatMap((sent) => (sent ? Effect.void : Effect.fail("closed" as const))),
                )
            }),
        run: run as Effect.Effect<never>,
        close: () => {
            if (closed) return
            closed = true
            for (const item of queue.splice(0)) {
                release(item)
                item.settled?.(false)
                item.d = undefined
                item.settled = undefined
            }
        },
    }
}

/** Optional Identify fields read when Identify is sent */
export interface IdentifyFields {
    /** Initial presence, from the latest presence.set intent or the configured gateway.presence */
    readonly presence?: GatewayPresenceUpdate | undefined
    /** Upper-case dispatch names Fluxer suppresses for this session. Omitted when empty */
    readonly ignoredEvents?: readonly string[] | undefined
    /** Session flags bitfield. Omitted when zero */
    readonly flags?: number | undefined
}

/** The commands a session sends after HELLO, and those it lends to presence, count and member-chunk owners */
export interface GatewayCommands {
    /** Send Resume when the session retained an ID and sequence at attempt start, otherwise Identify */
    readonly authenticate: () => void
    readonly presence: (update: GatewayPresenceUpdate, settled?: (sent: boolean) => void) => InternalSubmission
    readonly memberSubscriptions: (
        subscriptions: GatewayPresenceMemberSubscriptions,
        settled?: (sent: boolean) => void,
    ) => InternalSubmission
    readonly guildCounts: (guildIds: readonly string[], nonce: string) => InternalSubmission
    readonly memberChunks: (
        payload: Readonly<Record<string, unknown>>,
        nonce: string,
        settled?: (sent: boolean) => void,
    ) => InternalSubmission
    readonly channelMemberCounts: (guildId: string, channelIds: readonly string[], nonce: string) => InternalSubmission
}

/** Build the typed commands over the immediate control path and the paced path */
export function gatewayCommands(
    control: SendCommand,
    paced: PacedSend,
    identity: {
        readonly token: Redacted.Redacted<string>
        /** Read at send time, so Resume carries the latest session ID and sequence */
        readonly session: Session
        readonly resuming: boolean
        /** Shard ID and count sent with Identify, when sharding is configured */
        readonly shard: readonly [number, number] | undefined
        /** Optional Identify fields, read when Identify is sent */
        readonly identify?: (() => IdentifyFields) | undefined
    },
): GatewayCommands {
    const { token, session, resuming, shard, identify } = identity
    return {
        authenticate: () => {
            if (resuming) {
                control(Opcode.resume, {
                    token: Redacted.value(token),
                    session_id: session.id,
                    seq: session.sequence,
                })
                return
            }
            const fields = identify?.() ?? {}
            control(Opcode.identify, {
                token: Redacted.value(token),
                properties: { os: platform(), browser: "Fluxerly.js", device: "Fluxerly.js" },
                ...(shard ? { shard } : {}),
                ...(fields.presence ? { presence: fields.presence } : {}),
                ...(fields.ignoredEvents?.length ? { ignored_events: fields.ignoredEvents } : {}),
                ...(fields.flags ? { flags: fields.flags } : {}),
            })
        },
        presence: (update, settled) => paced(Opcode.presenceUpdate, update, settled),
        memberSubscriptions: (subscriptions, settled) => paced(Opcode.memberSubscriptions, subscriptions, settled),
        guildCounts: (guildIds, nonce) => paced(Opcode.requestGuildCounts, { guild_ids: guildIds, nonce }),
        memberChunks: (payload, nonce, settled) => paced(Opcode.requestGuildMembers, { ...payload, nonce }, settled),
        channelMemberCounts: (guildId, channelIds, nonce) =>
            paced(Opcode.requestChannelMemberCounts, { guild_id: guildId, channel_ids: channelIds, nonce }),
    }
}
