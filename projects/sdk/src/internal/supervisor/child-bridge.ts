/**
 * Child-side supervisor bridge and child option snapshotting used by supervisor.child.run
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import type { ClientDiagnostics, ConnectionState } from "#sdk/client"
import { ConfigurationError, ConnectionError } from "#sdk/errors"
import { attachAccountLimits, attachIdentifyGate, type AccountLimits, type IdentifyGate } from "#sdk/internal/client"
import { childClientOptionKeys, childClientOptionsError } from "#sdk/internal/configuration"
import { record, safeInteger } from "#sdk/internal/decode/primitives"
import type { MemberRequestSlot } from "#sdk/internal/member-chunks"
import type { SessionStore } from "#sdk/sharding"
import { SupervisorChildError, type SupervisorAssignment, type SupervisorChildSharding } from "#sdk/supervisor"
import { supervisorOptionError } from "./options.js"
import {
    defaultDiagnosticsIntervalMs,
    hasExactKeys,
    isAssignmentFrame,
    isGenerationRequestFrame,
    memberAnswerMs,
    parseAssignmentShards,
    positiveTimer,
} from "./protocol.js"

/** Child options read once before the helper waits for an assignment. T is the entry point's client options type */
export interface ChildSettings<T extends object, Configure> {
    readonly clientOptions: Omit<T, "token" | "sharding">
    /** The child's session store, added to the shards the parent assigns */
    readonly sessions: SessionStore | undefined
    /** The child's cache refill choice for resumed sessions, added to the shards the parent assigns */
    readonly refillCaches: unknown
    readonly token: string | undefined
    readonly configure: Configure
}

/**
 * Read the child options once, so later getter changes cannot alter the client or configure callback. A throw here comes
 * from reading the caller options
 */
export function readChildOptions<T extends object, Configure extends (context: never) => unknown>(options: {
    readonly token: string | undefined
    readonly clientOptions?: Omit<T, "token" | "sharding"> & { readonly sharding?: SupervisorChildSharding }
    readonly configure: Configure
}): ChildSettings<T, Configure> | ConfigurationError {
    const invalidOptions = supervisorOptionError(
        options,
        ["token", "clientOptions", "configure"],
        "configuration",
        "Supervisor child options",
    )
    if (invalidOptions) return invalidOptions
    const clientOptions: Readonly<Record<string, unknown>> | undefined = options.clientOptions
    const invalid = childClientOptionsError(clientOptions)
    if (invalid) return invalid
    const copied: Record<string, unknown> = {}
    let sessions: SessionStore | undefined
    let refillCaches: unknown
    for (const key of childClientOptionKeys) {
        const value = clientOptions?.[key]
        if (key === "sharding") {
            const sharding = value as SupervisorChildSharding | undefined
            sessions = sharding?.sessions
            refillCaches = sharding?.refillCaches
        } else if (value !== undefined) copied[key] = value
    }
    const configure = options.configure
    return {
        sessions,
        refillCaches,
        clientOptions: copied as Omit<T, "token" | "sharding">,
        token: options.token,
        // Keep the options object as the receiver, as a method call on it would
        configure: ((context: never) => Reflect.apply(configure, options, [context])) as Configure,
    }
}

/** The client options for one assigned child, with the parent's Identify gate and account limits attached */
export function childClientOptions<T extends object>(
    settings: ChildSettings<T, unknown>,
    assignment: SupervisorAssignment,
    bridge: ChildBridge,
): T {
    // The child client validates refillCaches with its own sharding options
    const sharding = {
        ...assignment,
        ...(settings.sessions === undefined ? {} : { sessions: settings.sessions }),
        ...(settings.refillCaches === undefined ? {} : { refillCaches: settings.refillCaches }),
    }
    return attachAccountLimits(
        attachIdentifyGate(
            { ...settings.clientOptions, token: settings.token, sharding } as unknown as T,
            bridge.identifyGate,
        ),
        bridge.accountLimits,
    )
}

/** The failure of a session start that the supervisor can no longer grant, because it stopped this child or lost contact */
function supervisorStopped(): ConnectionError {
    return new ConnectionError("gateway", "closed", null, {
        details: { detail: "the supervisor stopped this child or lost contact with it" },
    })
}

interface PendingPermit {
    readonly send: () => void
    readonly resume: (effect: Effect.Effect<void, ConnectionError>) => void
}

const unreachable: MemberRequestSlot = Object.freeze({ kind: "unreachable" })

/** Child-side IPC bridge. It owns no process signals and reports no child output */
export class ChildBridge {
    readonly #assignment = Deferred.makeUnsafe<SupervisorAssignment, SupervisorChildError>()
    readonly #stop = Deferred.makeUnsafe<void, SupervisorChildError>()
    readonly #pending = new Map<number, PendingPermit>()
    readonly #cancelled = new Set<number>()
    /** Member request slots waiting for the parent's answer, by request ID */
    readonly #memberAnswers = new Map<number, (slot: MemberRequestSlot) => void>()
    /** Host time at which the latest global pause the parent relayed ends */
    #globalPauseUntil = 0
    #onGlobalPause: ((waitMs: number) => void) | undefined
    #generation: number | undefined
    #diagnosticsIntervalMs = defaultDiagnosticsIntervalMs
    #drainMs = 0
    #diagnosticsTimer: ReturnType<typeof setInterval> | undefined
    #nextRequestId = 0
    #stopping = false
    #ended = false
    #cleaned = false
    readonly #abort = new AbortController()

    readonly signal: AbortSignal = this.#abort.signal

    readonly identifyGate: IdentifyGate = {
        permit: (shardId, send) => this.#permit(shardId, send),
    }

    readonly accountLimits: AccountLimits = {
        shareGlobalPause: (waitMs) => {
            if (!this.#ended && this.#generation !== undefined && positiveTimer(waitMs))
                this.#send({ type: "globalPause", generation: this.#generation, waitMs })
        },
        onGlobalPause: (listener) => {
            this.#onGlobalPause = listener
            const waitMs = Math.ceil(this.#globalPauseUntil - performance.now())
            if (waitMs > 0) listener(waitMs)
        },
        members: {
            request: () => this.#memberRequest(),
            sent: () => {
                if (!this.#ended && this.#generation !== undefined)
                    this.#send({ type: "memberSent", generation: this.#generation })
            },
        },
    }

    private readonly onMessage = (message: unknown) => this.#message(message)
    private readonly onDisconnect = () => this.#disconnect()

    private constructor() {
        process.on("message", this.onMessage)
        process.once("disconnect", this.onDisconnect)
        if (!this.#send({ type: "hello" })) this.#disconnect()
    }

    static open(): Effect.Effect<ChildBridge, SupervisorChildError> {
        return Effect.suspend(() => {
            if (typeof process.send !== "function" || !process.connected)
                return Effect.fail(new SupervisorChildError("disconnected"))
            return Effect.succeed(new ChildBridge())
        })
    }

    waitForAssignment(): Effect.Effect<SupervisorAssignment, SupervisorChildError> {
        return Deferred.await(this.#assignment)
    }

    waitForStop(): Effect.Effect<void, SupervisorChildError> {
        return Deferred.await(this.#stop)
    }

    ready() {
        if (!this.#ended && this.#generation !== undefined) this.#send({ type: "ready", generation: this.#generation })
    }

    state(state: ConnectionState) {
        if (!this.#ended && this.#generation !== undefined)
            this.#send({ type: "state", generation: this.#generation, state })
    }

    /** How long a stop requested by the parent lets running work finish, within the parent's shutdownTimeoutMs */
    get drainMs() {
        return this.#drainMs
    }

    failed(reason: "client" | "configure" | "sharding") {
        if (!this.#ended && this.#generation !== undefined)
            this.#send({ type: "failed", generation: this.#generation, reason })
    }

    /**
     * Send the client's diagnostics now and then at the parent's interval until this bridge closes. The timer does not
     * keep the process alive
     */
    reportDiagnostics(read: () => ClientDiagnostics) {
        if (this.#diagnosticsTimer || this.#ended) return
        const report = () => {
            if (!this.#ended && this.#generation !== undefined)
                this.#send({ type: "diagnostics", generation: this.#generation, diagnostics: read() })
        }
        report()
        this.#diagnosticsTimer = setInterval(report, this.#diagnosticsIntervalMs)
        this.#diagnosticsTimer.unref()
    }

    close() {
        if (!this.#ended) {
            this.#ended = true
            this.#abort.abort()
            if (this.#generation !== undefined) this.#send({ type: "closed", generation: this.#generation })
        }
        Deferred.doneUnsafe(this.#stop, Effect.void)
        this.#cleanup(true)
    }

    #permit(shardId: number, send: () => void): Effect.Effect<void, ConnectionError> {
        const bridge = this
        return Effect.callback<void, ConnectionError>((resume) => {
            const generation = bridge.#generation
            const requestId = bridge.#nextRequestId++
            if (bridge.#ended || bridge.#stopping || generation === undefined) {
                resume(Effect.fail(supervisorStopped()))
                return
            }
            bridge.#pending.set(requestId, { send, resume })
            if (!bridge.#send({ type: "identify", generation, requestId, shardId })) {
                bridge.#pending.delete(requestId)
                resume(Effect.fail(supervisorStopped()))
                return
            }
            return Effect.sync(() => {
                if (bridge.#pending.delete(requestId)) {
                    bridge.#cancelled.add(requestId)
                    bridge.#send({ type: "cancel", generation, requestId })
                }
            })
        })
    }

    /**
     * Ask the parent for a member request slot. The answer is unreachable at once without a channel, when the channel
     * closes, or after memberAnswerMs without an answer, so a child never waits on a parent that cannot answer.
     * Interruption or a missed answer withdraws the request, so a late grant frees its slot again
     */
    #memberRequest(): Effect.Effect<MemberRequestSlot> {
        const bridge = this
        return Effect.callback<MemberRequestSlot>((resume) => {
            const generation = bridge.#generation
            if (bridge.#ended || generation === undefined) {
                resume(Effect.succeed(unreachable))
                return
            }
            const requestId = bridge.#nextRequestId++
            const withdraw = () => bridge.#send({ type: "memberWithdrawn", generation, requestId })
            const timer = setTimeout(() => {
                if (!bridge.#memberAnswers.delete(requestId)) return
                withdraw()
                resume(Effect.succeed(unreachable))
            }, memberAnswerMs)
            bridge.#memberAnswers.set(requestId, (slot) => {
                clearTimeout(timer)
                resume(Effect.succeed(slot))
            })
            if (!bridge.#send({ type: "memberRequest", generation, requestId })) {
                bridge.#memberAnswers.delete(requestId)
                clearTimeout(timer)
                resume(Effect.succeed(unreachable))
                return
            }
            return Effect.sync(() => {
                if (!bridge.#memberAnswers.delete(requestId)) return
                clearTimeout(timer)
                withdraw()
            })
        })
    }

    /** A granted slot that reports exactly once whether its request reached the socket */
    #grantedMember(generation: number, requestId: number): MemberRequestSlot {
        let reported = false
        const report = (type: "memberSent" | "memberWithdrawn") => {
            if (reported) return
            reported = true
            if (!this.#ended) this.#send({ type, generation, requestId })
        }
        return { kind: "granted", sent: () => report("memberSent"), withdraw: () => report("memberWithdrawn") }
    }

    #message(message: unknown) {
        if (this.#ended) return
        if (!record(message) || typeof message.type !== "string") return this.#protocol()
        if (
            this.#memberAnswerMessage(message) ||
            this.#globalPauseMessage(message) ||
            this.#assignmentMessage(message) ||
            this.#grantMessage(message) ||
            this.#cancelledMessage(message) ||
            this.#deniedMessage(message) ||
            this.#shutdownMessage(message)
        )
            return
        this.#protocol()
    }

    /** Deliver the parent's answer to a member request. Returns false for any other message */
    #memberAnswerMessage(message: Record<string, unknown>): boolean {
        if (!(
            (message.type === "memberGrant" || message.type === "memberDenied") &&
            hasExactKeys(
                message,
                message.type === "memberGrant"
                    ? ["type", "generation", "requestId"]
                    : ["type", "generation", "requestId", "retryAfterMs"],
            ) &&
            safeInteger(message.generation) &&
            message.generation === this.#generation &&
            safeInteger(message.requestId) &&
            (message.type === "memberGrant" || positiveTimer(message.retryAfterMs))
        ))
            return false
        const answer = this.#memberAnswers.get(message.requestId)
        // An answer after this child stopped waiting is ignored. The child withdrew that request then
        if (!answer) return true
        this.#memberAnswers.delete(message.requestId)
        answer(
            message.type === "memberGrant"
                ? this.#grantedMember(message.generation, message.requestId)
                : { kind: "refused", retryAfterMs: message.retryAfterMs as number },
        )
        return true
    }

    /** Apply a global pause another child learned. Returns false for any other message */
    #globalPauseMessage(message: Record<string, unknown>): boolean {
        if (!(
            message.type === "globalPause" &&
            hasExactKeys(message, ["type", "generation", "waitMs"]) &&
            message.generation === this.#generation &&
            positiveTimer(message.waitMs)
        ))
            return false
        const until = performance.now() + message.waitMs
        if (until > this.#globalPauseUntil) {
            this.#globalPauseUntil = until
            this.#onGlobalPause?.(message.waitMs)
        }
        return true
    }

    /** Accept this child's shard assignment. Returns false for any other message */
    #assignmentMessage(message: Record<string, unknown>): boolean {
        if (!isAssignmentFrame(message)) return false
        if (this.#generation !== undefined) {
            this.#protocol()
            return true
        }
        const shardIds = parseAssignmentShards(message.assignment.shardIds, message.assignment.totalShards)
        if (!shardIds) {
            this.#protocol()
            return true
        }
        this.#generation = message.generation
        this.#diagnosticsIntervalMs = message.diagnosticsIntervalMs
        this.#drainMs = message.drainMs
        Deferred.doneUnsafe(
            this.#assignment,
            Effect.succeed(
                Object.freeze({
                    totalShards: message.assignment.totalShards,
                    shardIds: Object.freeze([...shardIds]),
                }),
            ),
        )
        return true
    }

    /** Let a waiting identify send now that the parent granted it. Returns false for any other message */
    #grantMessage(message: Record<string, unknown>): boolean {
        if (!isGenerationRequestFrame(message, "grant", this.#generation)) return false
        const pending = this.#pending.get(message.requestId)
        if (!pending) {
            if (!this.#cancelled.delete(message.requestId)) this.#protocol()
            return true
        }
        this.#pending.delete(message.requestId)
        const generation = this.#generation
        pending.resume(
            Effect.uninterruptible(
                Effect.try({
                    try: () => {
                        if (this.#stopping || this.#ended) throw new Error("closed")
                        pending.send()
                        if (
                            generation === undefined ||
                            !this.#send({ type: "sent", generation, requestId: message.requestId })
                        )
                            throw new Error("closed")
                    },
                    catch: () => supervisorStopped(),
                }),
            ),
        )
        return true
    }

    /** Forget an identify the parent confirmed as cancelled. Returns false for any other message */
    #cancelledMessage(message: Record<string, unknown>): boolean {
        if (!isGenerationRequestFrame(message, "cancelled", this.#generation)) return false
        this.#cancelled.delete(message.requestId)
        return true
    }

    /** Fail a waiting identify the parent's coordinator refused. Returns false for any other message */
    #deniedMessage(message: Record<string, unknown>): boolean {
        if (!isGenerationRequestFrame(message, "denied", this.#generation)) return false
        const pending = this.#pending.get(message.requestId)
        if (!pending) {
            if (!this.#cancelled.delete(message.requestId)) this.#protocol()
            return true
        }
        this.#pending.delete(message.requestId)
        // The parent logged the coordinator's failure. The client retries this like a network failure
        pending.resume(
            Effect.fail(
                new ConnectionError("gateway", "network", null, {
                    details: {
                        detail: "the supervisor's identify coordinator did not grant permission to start a new session",
                    },
                    hint: "Check the supervisor's records with code supervisor.identifyPermitFailed and the permit function of its identify.coordinator",
                }),
            ),
        )
        return true
    }

    /** Begin stopping when the parent asks. Returns false for any other message */
    #shutdownMessage(message: Record<string, unknown>): boolean {
        if (!(
            message.type === "shutdown" &&
            hasExactKeys(message, ["type", "generation"]) &&
            message.generation === this.#generation
        ))
            return false
        this.#stopping = true
        this.#abort.abort()
        Deferred.doneUnsafe(this.#stop, Effect.void)
        return true
    }

    #disconnect() {
        if (this.#ended) return this.#cleanup(false)
        this.#ended = true
        this.#stopping = true
        this.#abort.abort()
        Deferred.doneUnsafe(this.#assignment, Effect.fail(new SupervisorChildError("disconnected")))
        Deferred.doneUnsafe(this.#stop, Effect.fail(new SupervisorChildError("disconnected")))
        this.#cleanup(false)
    }

    #protocol() {
        if (this.#ended) return this.#cleanup(false)
        this.#ended = true
        this.#stopping = true
        this.#abort.abort()
        Deferred.doneUnsafe(this.#assignment, Effect.fail(new SupervisorChildError("protocol")))
        Deferred.doneUnsafe(this.#stop, Effect.fail(new SupervisorChildError("protocol")))
        this.#cleanup(false)
    }

    #cleanup(notifyCancellation: boolean) {
        if (this.#cleaned) return
        this.#cleaned = true
        if (this.#diagnosticsTimer) clearInterval(this.#diagnosticsTimer)
        this.#diagnosticsTimer = undefined
        process.off("message", this.onMessage)
        process.off("disconnect", this.onDisconnect)
        for (const [requestId, pending] of this.#pending) {
            if (notifyCancellation && this.#generation !== undefined)
                this.#send({ type: "cancel", generation: this.#generation, requestId })
            pending.resume(Effect.fail(supervisorStopped()))
        }
        this.#pending.clear()
        this.#cancelled.clear()
        const answers = [...this.#memberAnswers.values()]
        this.#memberAnswers.clear()
        for (const answer of answers) answer(unreachable)
        this.#onGlobalPause = undefined
    }

    #send(message: object): boolean {
        try {
            if (!process.connected || typeof process.send !== "function") return false
            process.send(message, undefined, undefined, (error) => {
                if (error) this.#disconnect()
            })
            return true
        } catch {
            // allow-silent: A false return makes the child treat the parent as disconnected and stop
            return false
        }
    }
}
