/**
 * Child-side supervisor bridge and child option snapshotting used by supervisor.child.run
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import type { ClientDiagnostics, ConnectionState } from "#sdk/client"
import { ConfigurationError, ConnectionError } from "#sdk/errors"
import { attachAccountLimits, attachIdentifyGate, type AccountLimits, type IdentifyGate } from "#sdk/internal/client"
import { childClientOptionKeys, childClientOptionsError, normalizeToken } from "#sdk/internal/configuration"
import { inputId, record, safeInteger } from "#sdk/internal/decode/primitives"
import { readCaller, suspendMarked } from "#sdk/internal/defects"
import type { MemberRequestSlot } from "#sdk/internal/member-chunks"
import {
    SupervisorChildError,
    SupervisorIpcError,
    type SupervisorAssignment,
    type SupervisorBroadcastEntry,
    type SupervisorChildSharding,
} from "#sdk/supervisor"
import { parseIpcTimeoutMs } from "./ipc.js"
import { supervisorOptionError } from "./options.js"
import {
    decodeIpcForwardError,
    defaultDiagnosticsIntervalMs,
    hasExactKeys,
    isAssignmentFrame,
    isGenerationRequestFrame,
    isIpcForwardResponseFrame,
    isIpcRequestFrame,
    isValidIpcTopic,
    isWireBroadcastEntry,
    maximumActiveIpcForwards,
    memberAnswerMs,
    parseAssignmentShards,
    positiveTimer,
    sanitizeIpcError,
    serializeIpcValue,
    type IpcForwardTarget,
    type SerializedIpcValue,
} from "./protocol.js"

/** Child options read once before the helper waits for an assignment. T is the entry point's client options type */
export interface ChildSettings<T extends object, Configure> {
    readonly clientOptions: Omit<T, "token" | "sharding">
    /** The child's session store, added to the shards the parent assigns */
    readonly sessions: unknown
    /** The child's cache refill choice for resumed sessions, added to the shards the parent assigns */
    readonly refillCaches: unknown
    readonly token: string | undefined
    readonly configure: Configure
}

/**
 * Read the child options once, so later getter changes cannot alter the client or configure callback. A throw here comes
 * from reading the caller options
 */
export function readChildOptions<T extends object, Configure extends (context: never) => unknown>(
    options: {
        readonly token: string | Redacted.Redacted<string> | undefined
        readonly clientOptions?: Omit<T, "token" | "sharding"> & {
            readonly sharding?: Omit<SupervisorChildSharding, "sessions"> & { readonly sessions?: unknown }
        }
        readonly configure: Configure
    },
    native = false,
): ChildSettings<T, Configure> | ConfigurationError {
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
    let sessions: unknown
    let refillCaches: unknown
    for (const key of childClientOptionKeys) {
        const value = clientOptions?.[key]
        if (key === "sharding") {
            const sharding = value as
                (Omit<SupervisorChildSharding, "sessions"> & { readonly sessions?: unknown }) | undefined
            sessions = sharding?.sessions
            refillCaches = sharding?.refillCaches
        } else if (value !== undefined) copied[key] = value
    }
    const rawToken = options.token
    const token =
        native && Redacted.isRedacted(rawToken)
            ? (Redacted.value(rawToken) as string | undefined)
            : (rawToken as string | undefined)
    const configure = options.configure
    return {
        sessions,
        refillCaches,
        clientOptions: copied as Omit<T, "token" | "sharding">,
        token,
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
    const normalizedToken = normalizeToken(settings.token)
    if (typeof normalizedToken === "string") bridge.addSecret?.(normalizedToken)
    if (typeof settings.token === "string") bridge.addSecret?.(settings.token)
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

interface PendingChildForward {
    readonly kind: "all" | "guild"
    readonly topic: string
    readonly timer: ReturnType<typeof setTimeout>
    readonly resume: (effect: Effect.Effect<unknown, SupervisorIpcError>) => void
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
    /** Application IPC topic handlers registered on this child */
    readonly #ipcHandlers = new Map<string, (payload: unknown) => unknown>()
    /** Child-originated IPC forwards awaiting parent answers, by request ID */
    readonly #ipcForwards = new Map<number, PendingChildForward>()
    /** Secrets masked from outbound IPC error summaries */
    readonly #extraSecrets: string[] = []
    #readSecrets: (() => readonly string[]) | undefined
    /** Host time at which the latest global pause the parent relayed ends */
    #globalPauseUntil = 0
    #onGlobalPause: ((waitMs: number) => void) | undefined
    #generation: number | undefined
    #diagnosticsIntervalMs = defaultDiagnosticsIntervalMs
    #drainMs = 0
    #diagnosticsTimer: ReturnType<typeof setInterval> | undefined
    #nextRequestId = 0
    #ready = false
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
        if (!this.#ended && this.#generation !== undefined) {
            this.#ready = true
            this.#send({ type: "ready", generation: this.#generation })
        }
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

    /** Register a secret value to mask from outbound IPC error summaries */
    addSecret(secret: string) {
        if (secret.length > 0 && !this.#extraSecrets.includes(secret)) this.#extraSecrets.push(secret)
    }

    /** Attach a reader for the child client logger's registered secrets */
    setSecretReader(read: () => readonly string[]) {
        this.#readSecrets = read
    }

    #secrets(): readonly string[] {
        const loggerSecrets = this.#readSecrets?.()
        if (loggerSecrets === undefined || loggerSecrets.length === 0) return this.#extraSecrets
        if (this.#extraSecrets.length === 0) return loggerSecrets
        return [...this.#extraSecrets, ...loggerSecrets]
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

    /** Register one topic handler for parent and cross-shard IPC requests, returning an unsubscribe callback */
    registerIpcHandler(topic: unknown, handler: unknown): (() => void) | ConfigurationError {
        if (!isValidIpcTopic(topic))
            return new ConfigurationError(
                "configuration",
                "The supervisor IPC topic must be a non-blank string of at most 128 characters",
            )
        if (typeof handler !== "function")
            return new ConfigurationError("handler", "The supervisor IPC handler must be a function")
        if (this.#ipcHandlers.has(topic))
            return new ConfigurationError(
                "configuration",
                `An IPC handler is already registered for topic ${JSON.stringify(topic)}`,
                { hint: "Remove the existing handler before registering another for the same topic" },
            )
        const registered = handler as (payload: unknown) => unknown
        if (!this.#ended) this.#ipcHandlers.set(topic, registered)
        let removed = false
        return () => {
            if (removed) return
            removed = true
            if (this.#ipcHandlers.get(topic) === registered) this.#ipcHandlers.delete(topic)
        }
    }

    /** Forward a broadcast IPC request through the parent supervisor to every running child */
    ipcBroadcast<T = unknown>(
        topic: unknown,
        payload: unknown,
        options?: unknown,
    ): Effect.Effect<readonly SupervisorBroadcastEntry<T>[], SupervisorIpcError> {
        return suspendMarked((): Effect.Effect<readonly SupervisorBroadcastEntry<T>[], SupervisorIpcError> => {
            if (!isValidIpcTopic(topic))
                return Effect.fail(
                    new SupervisorIpcError("input", {
                        detail: "The supervisor IPC topic must be a non-blank string of at most 128 characters",
                    }),
                )
            const timeoutMs = readCaller(() => parseIpcTimeoutMs(options, topic))
            if (timeoutMs instanceof SupervisorIpcError) return Effect.fail(timeoutMs)
            const serialized = serializeIpcValue(payload)
            if (!serialized.ok)
                return Effect.fail(
                    serialized.reason === "payloadTooLarge"
                        ? new SupervisorIpcError("payloadTooLarge", { topic })
                        : new SupervisorIpcError("input", {
                              topic,
                              detail: "The supervisor IPC payload must be JSON-serializable",
                          }),
                )
            return this.#forwardIpc<readonly SupervisorBroadcastEntry<T>[]>(
                { kind: "all" },
                topic,
                serialized,
                timeoutMs,
            )
        })
    }

    /** Forward a guild-routed IPC request through the parent supervisor to the shard owner */
    ipcRequestForGuild<T = unknown>(
        guildId: unknown,
        topic: unknown,
        payload: unknown,
        options?: unknown,
    ): Effect.Effect<T, SupervisorIpcError> {
        return suspendMarked((): Effect.Effect<T, SupervisorIpcError> => {
            const safeTopic = isValidIpcTopic(topic) ? topic : null
            const canonicalGuildId = inputId(guildId)
            if (canonicalGuildId === undefined)
                return Effect.fail(
                    new SupervisorIpcError("input", {
                        topic: safeTopic,
                        detail: "The community ID must be a decimal ID string",
                    }),
                )
            if (safeTopic === null)
                return Effect.fail(
                    new SupervisorIpcError("input", {
                        detail: "The supervisor IPC topic must be a non-blank string of at most 128 characters",
                    }),
                )
            const timeoutMs = readCaller(() => parseIpcTimeoutMs(options, safeTopic))
            if (timeoutMs instanceof SupervisorIpcError) return Effect.fail(timeoutMs)
            const serialized = serializeIpcValue(payload)
            if (!serialized.ok)
                return Effect.fail(
                    serialized.reason === "payloadTooLarge"
                        ? new SupervisorIpcError("payloadTooLarge", { topic: safeTopic })
                        : new SupervisorIpcError("input", {
                              topic: safeTopic,
                              detail: "The supervisor IPC payload must be JSON-serializable",
                          }),
                )
            return this.#forwardIpc<T>({ kind: "guild", guildId: canonicalGuildId }, safeTopic, serialized, timeoutMs)
        })
    }

    #forwardIpc<T>(
        target: IpcForwardTarget,
        topic: string,
        serialized: Extract<SerializedIpcValue, { readonly ok: true }>,
        timeoutMs: number,
    ): Effect.Effect<T, SupervisorIpcError> {
        const bridge = this
        return Effect.callback<T, SupervisorIpcError>((resume) => {
            const generation = bridge.#generation
            if (bridge.#ended || bridge.#stopping) {
                resume(Effect.fail(new SupervisorIpcError("disconnected", { topic })))
                return
            }
            if (generation === undefined || !bridge.#ready) {
                resume(Effect.fail(new SupervisorIpcError("notReady", { topic })))
                return
            }
            if (bridge.#ipcForwards.size >= maximumActiveIpcForwards) {
                resume(
                    Effect.fail(
                        new SupervisorIpcError("notReady", {
                            topic,
                            detail: "Too many supervisor IPC requests are already in flight",
                        }),
                    ),
                )
                return
            }
            const requestId = bridge.#nextRequestId++
            const timer = setTimeout(() => {
                if (!bridge.#ipcForwards.delete(requestId)) return
                if (!bridge.#ended) bridge.#send({ type: "ipcForwardCancel", generation, requestId })
                resume(Effect.fail(new SupervisorIpcError("timeout", { topic })))
            }, timeoutMs)
            bridge.#ipcForwards.set(requestId, {
                kind: target.kind,
                topic,
                timer,
                resume: (effect) => resume(effect as Effect.Effect<T, SupervisorIpcError>),
            })
            const sent = bridge.#send({
                type: "ipcForward",
                generation,
                requestId,
                target,
                topic,
                timeoutMs,
                ...(serialized.hasValue ? { payload: serialized.value } : {}),
            })
            if (!sent) {
                if (bridge.#ipcForwards.delete(requestId)) {
                    clearTimeout(timer)
                    resume(Effect.fail(new SupervisorIpcError("disconnected", { topic })))
                }
                return
            }
            return Effect.sync(() => {
                if (bridge.#ipcForwards.delete(requestId)) {
                    clearTimeout(timer)
                    if (!bridge.#ended) bridge.#send({ type: "ipcForwardCancel", generation, requestId })
                }
            })
        })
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
            this.#ipcRequestMessage(message) ||
            this.#ipcForwardResponseMessage(message) ||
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

    /** Answer one parent-routed typed JSON IPC request without letting handler failures crash the child */
    #ipcRequestMessage(message: Record<string, unknown>): boolean {
        if (message.type !== "ipcRequest") return false
        if (!isIpcRequestFrame(message, this.#generation)) return false
        const { generation, requestId, topic } = message
        const payload = "payload" in message ? message.payload : undefined
        const handler = this.#ipcHandlers.get(topic)
        if (!handler) {
            this.#send({
                type: "ipcResponse",
                generation,
                requestId,
                ok: false,
                error: {
                    name: "SupervisorIpcError",
                    message: `No IPC handler is registered for topic ${JSON.stringify(topic)}`,
                    code: "supervisor.ipc.handlerFailed",
                },
            })
            return true
        }
        let execution: Promise<unknown>
        try {
            execution = Promise.resolve(handler(payload))
        } catch (error) {
            execution = Promise.reject(error)
        }
        void execution.then(
            (value) => {
                if (this.#ended || this.#generation !== generation) return
                const serialized = serializeIpcValue(value)
                if (!serialized.ok) {
                    this.#send({
                        type: "ipcResponse",
                        generation,
                        requestId,
                        ok: false,
                        error:
                            serialized.reason === "payloadTooLarge"
                                ? {
                                      name: "SupervisorIpcError",
                                      message: "The child IPC response exceeded the 262,144-byte JSON size limit",
                                      code: "supervisor.ipc.payloadTooLarge",
                                  }
                                : {
                                      name: "SupervisorIpcError",
                                      message:
                                          "The child IPC handler returned a value that cannot be serialized as JSON",
                                      code: "supervisor.ipc.handlerFailed",
                                  },
                    })
                    return
                }
                this.#send({
                    type: "ipcResponse",
                    generation,
                    requestId,
                    ok: true,
                    ...(serialized.hasValue ? { value: serialized.value } : {}),
                })
            },
            (error: unknown) => {
                if (this.#ended || this.#generation !== generation) return
                this.#send({
                    type: "ipcResponse",
                    generation,
                    requestId,
                    ok: false,
                    error: sanitizeIpcError(error, this.#secrets()),
                })
            },
        )
        return true
    }

    /** Deliver the parent's answer to a child-originated ipcForward call */
    #ipcForwardResponseMessage(message: Record<string, unknown>): boolean {
        if (message.type !== "ipcForwardResponse") return false
        if (!isIpcForwardResponseFrame(message, this.#generation)) return false
        const pending = this.#ipcForwards.get(message.requestId)
        if (!pending) return true
        this.#ipcForwards.delete(message.requestId)
        clearTimeout(pending.timer)
        if (!message.ok) {
            pending.resume(Effect.fail(decodeIpcForwardError(message.error, pending.topic)))
            return true
        }
        if (pending.kind === "guild") {
            pending.resume(Effect.succeed("value" in message ? message.value : undefined))
            return true
        }
        const raw = "value" in message ? message.value : undefined
        if (!Array.isArray(raw) || !raw.every(isWireBroadcastEntry)) {
            pending.resume(Effect.fail(new SupervisorIpcError("disconnected", { topic: pending.topic })))
            this.#protocol()
            return true
        }
        const entries = raw.map((entry) =>
            entry.ok
                ? Object.freeze({
                      childId: entry.childId,
                      ok: true as const,
                      value: "value" in entry ? entry.value : undefined,
                  })
                : Object.freeze({
                      childId: entry.childId,
                      ok: false as const,
                      error: decodeIpcForwardError(entry.error, pending.topic, entry.childId),
                  }),
        )
        pending.resume(Effect.succeed(Object.freeze(entries)))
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
        const forwards = [...this.#ipcForwards.values()]
        this.#ipcForwards.clear()
        for (const pending of forwards) {
            clearTimeout(pending.timer)
            pending.resume(Effect.fail(new SupervisorIpcError("disconnected", { topic: pending.topic })))
        }
        this.#ipcHandlers.clear()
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
