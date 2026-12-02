/**
 * Parent-side supervisor typed JSON IPC: Broadcast fan-out, guild-routed requests, child-originated forwarding and
 * per-slot pending request cleanup
 */
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import { inputId, record } from "#sdk/internal/decode/primitives"
import { readCaller, suspendMarked } from "#sdk/internal/defects"
import { guildShardId } from "#sdk/internal/sharding"
import { SupervisorIpcError, type SupervisorBroadcastEntry, type SupervisorState } from "#sdk/supervisor"
import type { ChildSlot } from "./assignments.js"
import {
    defaultIpcTimeoutMs,
    encodeIpcForwardError,
    isIpcForwardCancelFrame,
    isIpcForwardFrame,
    isIpcResponseFrame,
    isValidIpcTopic,
    maximumActiveIpcForwards,
    maximumPendingIpcRequests,
    positiveTimer,
    serializeIpcValue,
    type SerializedIpcValue,
    type WireBroadcastEntry,
} from "./protocol.js"

interface PendingParentIpcRequest {
    readonly slot: ChildSlot
    readonly generation: number
    readonly topic: string
    readonly timer: ReturnType<typeof setTimeout>
    readonly resolve: (value: unknown) => void
    readonly reject: (error: SupervisorIpcError) => void
}

interface ActiveForward {
    readonly slot: ChildSlot
    readonly generation: number
    readonly requestId: number
    readonly fiber: Fiber.Fiber<void>
}

export interface IpcHost {
    readonly state: () => SupervisorState
    readonly isStoppingOrFailed: () => boolean
    readonly isResharding: () => boolean
    readonly slots: () => readonly ChildSlot[]
    readonly sendIpc: (slot: ChildSlot, message: object, onFailure: () => void) => boolean
}

/** Validate shared IPC options (timeoutMs only) and return the effective deadline in milliseconds */
export function parseIpcTimeoutMs(options: unknown, topic: string | null): number | SupervisorIpcError {
    if (options === undefined) return defaultIpcTimeoutMs
    if (!record(options))
        return new SupervisorIpcError("input", {
            topic,
            detail: "Supervisor IPC options must be an object",
        })
    const unsupported = Object.keys(options).find((key) => key !== "timeoutMs")
    if (unsupported !== undefined)
        return new SupervisorIpcError("input", {
            topic,
            detail: `Unsupported supervisor IPC option ${JSON.stringify(unsupported)}`,
        })
    const timeoutMs = options.timeoutMs
    if (timeoutMs !== undefined && !positiveTimer(timeoutMs))
        return new SupervisorIpcError("input", {
            topic,
            detail: 'The supervisor IPC option "timeoutMs" must be an integer from 1 through 2,147,483,647 milliseconds',
        })
    return timeoutMs ?? defaultIpcTimeoutMs
}

function serializePayloadOrFail(
    payload: unknown,
    topic: string,
): Extract<SerializedIpcValue, { readonly ok: true }> | SupervisorIpcError {
    const serialized = serializeIpcValue(payload)
    if (!serialized.ok)
        return serialized.reason === "payloadTooLarge"
            ? new SupervisorIpcError("payloadTooLarge", { topic })
            : new SupervisorIpcError("input", {
                  topic,
                  detail: "The supervisor IPC payload must be JSON-serializable",
              })
    return serialized
}

function wireBroadcastEntries(entries: readonly SupervisorBroadcastEntry<unknown>[]): readonly WireBroadcastEntry[] {
    return entries.map((entry): WireBroadcastEntry =>
        entry.ok
            ? {
                  childId: entry.childId,
                  ok: true,
                  ...(entry.value === undefined ? {} : { value: entry.value }),
              }
            : {
                  childId: entry.childId,
                  ok: false,
                  error: encodeIpcForwardError(entry.error),
              },
    )
}

/** Owns parent-side typed JSON IPC requests, guild routing and child-originated forwarding for one supervisor */
export class SupervisorIpc {
    readonly #host: IpcHost
    readonly #pending = new Map<number, PendingParentIpcRequest>()
    readonly #forwards = new Set<ActiveForward>()
    #nextRequestId = 0

    constructor(host: IpcHost) {
        this.#host = host
    }

    /** Fan out one typed IPC request to every currently running child and settle each child independently */
    broadcast<T = unknown>(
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
            const serialized = serializePayloadOrFail(payload, topic)
            if (serialized instanceof SupervisorIpcError) return Effect.fail(serialized)
            const state = this.#host.state()
            if (state === "idle" || state === "starting")
                return Effect.fail(
                    new SupervisorIpcError("notReady", {
                        topic,
                        detail: "The supervisor is not running yet",
                    }),
                )
            if (state === "stopping" || state === "closed" || state === "failed")
                return Effect.fail(
                    new SupervisorIpcError("disconnected", {
                        topic,
                        detail: "The supervisor is not running",
                    }),
                )
            if (this.#host.isResharding())
                return Effect.fail(
                    new SupervisorIpcError("notReady", {
                        topic,
                        detail: "The supervisor is resharding and cannot handle IPC requests yet",
                    }),
                )
            const targets = this.#host
                .slots()
                .filter(
                    (slot) =>
                        slot.state === "running" &&
                        slot.ready &&
                        slot.child?.connected === true &&
                        slot.disconnectTimer === undefined,
                )
            if (targets.length === 0)
                return Effect.fail(
                    new SupervisorIpcError("notReady", {
                        topic,
                        detail: "No supervisor children are currently ready to handle IPC requests",
                    }),
                )
            return Effect.all(
                targets.map((slot) => this.#requestSlotEntry<T>(slot, topic, serialized, timeoutMs)),
                { concurrency: "unbounded" },
            ).pipe(Effect.map((entries) => Object.freeze(entries)))
        })
    }

    /** Route one typed IPC request to the single child owning the shard for guildId */
    requestForGuild<T = unknown>(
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
            const serialized = serializePayloadOrFail(payload, safeTopic)
            if (serialized instanceof SupervisorIpcError) return Effect.fail(serialized)
            const state = this.#host.state()
            if (state === "stopping" || state === "closed" || state === "failed")
                return Effect.fail(
                    new SupervisorIpcError("disconnected", {
                        topic: safeTopic,
                        detail: "The supervisor is not running",
                    }),
                )
            const slots = this.#host.slots()
            if (slots.length === 0)
                return Effect.fail(
                    new SupervisorIpcError("notReady", {
                        topic: safeTopic,
                        detail: "The supervisor shard plan is not ready yet",
                    }),
                )
            const totalShards = slots[0]!.configuration.assignment.totalShards
            const shardId = guildShardId(canonicalGuildId, totalShards)
            const owner = slots.find((slot) => slot.configuration.assignment.shardIds.includes(shardId))
            if (!owner)
                return Effect.fail(
                    new SupervisorIpcError("notOwned", {
                        topic: safeTopic,
                        detail: `No supervisor child owns shard ${shardId}`,
                    }),
                )
            if (
                state !== "running" ||
                this.#host.isResharding() ||
                owner.state !== "running" ||
                !owner.ready ||
                owner.child?.connected !== true ||
                owner.disconnectTimer !== undefined
            )
                return Effect.fail(
                    new SupervisorIpcError("notReady", {
                        topic: safeTopic,
                        childId: owner.configuration.id,
                        detail: `Supervisor child ${JSON.stringify(owner.configuration.id)} is not ready to handle IPC requests`,
                    }),
                )
            return this.#requestSlot<T>(owner, safeTopic, serialized, timeoutMs)
        })
    }

    /** Handle a child's ipcResponse or ipcForward frame. Returns false for any other or malformed frame */
    handleMessage(slot: ChildSlot, generation: number, message: Record<string, unknown>): boolean {
        if (message.type === "ipcResponse") {
            if (!isIpcResponseFrame(message, generation)) return false
            const pending = this.#pending.get(message.requestId)
            // Ignore late responses after timeout or caller cancellation
            if (!pending || pending.slot !== slot || pending.generation !== generation) return true
            this.#pending.delete(message.requestId)
            clearTimeout(pending.timer)
            if (message.ok) {
                pending.resolve("value" in message ? message.value : undefined)
                return true
            }
            if (message.error.code === "supervisor.ipc.payloadTooLarge") {
                pending.reject(
                    new SupervisorIpcError("payloadTooLarge", {
                        topic: pending.topic,
                        childId: slot.configuration.id,
                    }),
                )
                return true
            }
            pending.reject(
                new SupervisorIpcError("handlerFailed", {
                    topic: pending.topic,
                    childId: slot.configuration.id,
                    remoteError: message.error,
                }),
            )
            return true
        }
        if (message.type === "ipcForward") {
            if (!isIpcForwardFrame(message, generation)) return false
            if (!slot.ready) {
                if (!slot.hello) return false
                this.#sendForwardFailure(
                    slot,
                    generation,
                    message.requestId,
                    new SupervisorIpcError("notReady", {
                        topic: message.topic,
                        childId: slot.configuration.id,
                        detail: `Supervisor child ${JSON.stringify(slot.configuration.id)} is not ready to forward IPC requests`,
                    }),
                )
                return true
            }
            this.#handleForward(slot, generation, message)
            return true
        }
        if (message.type === "ipcForwardCancel") {
            if (!isIpcForwardCancelFrame(message, generation)) return false
            if (!slot.ready) return slot.hello
            this.#cancelForward(slot, generation, message.requestId)
            return true
        }
        return false
    }

    /** Fail all pending IPC requests targeting a child and cancel forwards it started when it disconnects or exits */
    onChildClosed(slot: ChildSlot, generation: number) {
        for (const [requestId, pending] of this.#pending) {
            if (pending.slot !== slot || pending.generation !== generation) continue
            this.#pending.delete(requestId)
            clearTimeout(pending.timer)
            pending.reject(
                new SupervisorIpcError("disconnected", {
                    topic: pending.topic,
                    childId: slot.configuration.id,
                }),
            )
        }
        for (const active of this.#forwards) {
            if (active.slot !== slot || active.generation !== generation) continue
            this.#forwards.delete(active)
            Effect.runFork(Fiber.interrupt(active.fiber))
        }
    }

    /** Fail every pending IPC request and cancel every in-flight forward when shutdown or resharding starts */
    onShutdownOrReshard() {
        for (const [requestId, pending] of this.#pending) {
            this.#pending.delete(requestId)
            clearTimeout(pending.timer)
            pending.reject(
                new SupervisorIpcError("disconnected", {
                    topic: pending.topic,
                    childId: pending.slot.configuration.id,
                }),
            )
        }
        for (const active of this.#forwards) {
            this.#forwards.delete(active)
            Effect.runFork(Fiber.interrupt(active.fiber))
        }
    }

    #requestSlot<T>(
        slot: ChildSlot,
        topic: string,
        serialized: Extract<SerializedIpcValue, { readonly ok: true }>,
        timeoutMs: number,
    ): Effect.Effect<T, SupervisorIpcError> {
        const ipc = this
        return Effect.callback<T, SupervisorIpcError>((resume) => {
            const childId = slot.configuration.id
            if (ipc.#pending.size >= maximumPendingIpcRequests) {
                resume(
                    Effect.fail(
                        new SupervisorIpcError("notReady", {
                            topic,
                            childId,
                            detail: "Too many supervisor IPC requests are already in flight",
                        }),
                    ),
                )
                return
            }
            const requestId = ipc.#nextRequestId++
            const generation = slot.generation
            const timer = setTimeout(() => {
                if (!ipc.#pending.delete(requestId)) return
                resume(Effect.fail(new SupervisorIpcError("timeout", { topic, childId })))
            }, timeoutMs)
            ipc.#pending.set(requestId, {
                slot,
                generation,
                topic,
                timer,
                resolve: (value) => resume(Effect.succeed(value as T)),
                reject: (error) => resume(Effect.fail(error)),
            })
            const frame = {
                type: "ipcRequest" as const,
                generation,
                requestId,
                topic,
                ...(serialized.hasValue ? { payload: serialized.value } : {}),
            }
            ipc.#host.sendIpc(slot, frame, () => {
                if (!ipc.#pending.delete(requestId)) return
                clearTimeout(timer)
                resume(Effect.fail(new SupervisorIpcError("disconnected", { topic, childId })))
            })
            return Effect.sync(() => {
                if (ipc.#pending.delete(requestId)) clearTimeout(timer)
            })
        })
    }

    #requestSlotEntry<T>(
        slot: ChildSlot,
        topic: string,
        serialized: Extract<SerializedIpcValue, { readonly ok: true }>,
        timeoutMs: number,
    ): Effect.Effect<SupervisorBroadcastEntry<T>> {
        const ipc = this
        return Effect.callback<SupervisorBroadcastEntry<T>>((resume) => {
            const childId = slot.configuration.id
            const failEntry = (error: SupervisorIpcError) =>
                resume(Effect.succeed(Object.freeze({ childId, ok: false as const, error })))
            if (ipc.#pending.size >= maximumPendingIpcRequests) {
                failEntry(
                    new SupervisorIpcError("notReady", {
                        topic,
                        childId,
                        detail: "Too many supervisor IPC requests are already in flight",
                    }),
                )
                return
            }
            const requestId = ipc.#nextRequestId++
            const generation = slot.generation
            const timer = setTimeout(() => {
                if (!ipc.#pending.delete(requestId)) return
                failEntry(new SupervisorIpcError("timeout", { topic, childId }))
            }, timeoutMs)
            ipc.#pending.set(requestId, {
                slot,
                generation,
                topic,
                timer,
                resolve: (value) =>
                    resume(Effect.succeed(Object.freeze({ childId, ok: true as const, value: value as T }))),
                reject: failEntry,
            })
            const frame = {
                type: "ipcRequest" as const,
                generation,
                requestId,
                topic,
                ...(serialized.hasValue ? { payload: serialized.value } : {}),
            }
            ipc.#host.sendIpc(slot, frame, () => {
                if (!ipc.#pending.delete(requestId)) return
                clearTimeout(timer)
                failEntry(new SupervisorIpcError("disconnected", { topic, childId }))
            })
            return Effect.sync(() => {
                if (ipc.#pending.delete(requestId)) clearTimeout(timer)
            })
        })
    }

    #cancelForward(slot: ChildSlot, generation: number, requestId: number) {
        for (const active of this.#forwards) {
            if (active.slot !== slot || active.generation !== generation || active.requestId !== requestId) continue
            this.#forwards.delete(active)
            Effect.runFork(Fiber.interrupt(active.fiber))
            return
        }
    }

    #handleForward(
        slot: ChildSlot,
        generation: number,
        message: {
            readonly requestId: number
            readonly target: { readonly kind: "all" } | { readonly kind: "guild"; readonly guildId: string }
            readonly topic: string
            readonly payload?: unknown
            readonly timeoutMs?: number
        },
    ) {
        if (this.#forwards.size >= maximumActiveIpcForwards) {
            this.#sendForwardFailure(
                slot,
                generation,
                message.requestId,
                new SupervisorIpcError("notReady", {
                    topic: message.topic,
                    detail: "Too many forwarded supervisor IPC requests are already in flight",
                }),
            )
            return
        }
        const payload = "payload" in message ? message.payload : undefined
        const options = message.timeoutMs === undefined ? undefined : { timeoutMs: message.timeoutMs }
        const request: Effect.Effect<unknown, SupervisorIpcError> =
            message.target.kind === "all"
                ? this.broadcast(message.topic, payload, options).pipe(Effect.map(wireBroadcastEntries))
                : this.requestForGuild(message.target.guildId, message.topic, payload, options)
        let active: ActiveForward | undefined
        let settled = false
        const fiber = Effect.runFork(
            request.pipe(
                Effect.onExit((exit) =>
                    Effect.sync(() => {
                        settled = true
                        if (active) this.#forwards.delete(active)
                        if (
                            this.#host.isStoppingOrFailed() ||
                            slot.generation !== generation ||
                            slot.child?.connected !== true ||
                            slot.disconnectTimer !== undefined
                        )
                            return
                        if (Exit.isSuccess(exit)) {
                            const serialized = serializeIpcValue(exit.value)
                            if (!serialized.ok) {
                                this.#sendForwardFailure(
                                    slot,
                                    generation,
                                    message.requestId,
                                    new SupervisorIpcError(
                                        serialized.reason === "payloadTooLarge" ? "payloadTooLarge" : "handlerFailed",
                                        { topic: message.topic },
                                    ),
                                )
                                return
                            }
                            this.#host.sendIpc(
                                slot,
                                {
                                    type: "ipcForwardResponse",
                                    generation,
                                    requestId: message.requestId,
                                    ok: true,
                                    ...(serialized.hasValue ? { value: serialized.value } : {}),
                                },
                                () => undefined,
                            )
                            return
                        }
                        if (Cause.hasInterruptsOnly(exit.cause)) return
                        const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
                        const error =
                            failure?._tag === "Fail" && failure.error instanceof SupervisorIpcError
                                ? failure.error
                                : new SupervisorIpcError("handlerFailed", {
                                      topic: message.topic,
                                      cause: Cause.squash(exit.cause),
                                  })
                        this.#sendForwardFailure(slot, generation, message.requestId, error)
                    }),
                ),
                // allow-silent: Every outcome is delivered to the requesting child through onExit above
                Effect.ignore,
            ),
        )
        if (!settled) {
            active = { slot, generation, requestId: message.requestId, fiber }
            this.#forwards.add(active)
        }
    }

    #sendForwardFailure(slot: ChildSlot, generation: number, requestId: number, error: SupervisorIpcError) {
        this.#host.sendIpc(
            slot,
            {
                type: "ipcForwardResponse",
                generation,
                requestId,
                ok: false,
                error: encodeIpcForwardError(error),
            },
            () => undefined,
        )
    }
}
