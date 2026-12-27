/**
 * Cross-child supervisor coordination: Identify pacing and coordinator permits, account-wide global rate-limit pause
 * relay and the shared member request window
 */
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Scope from "effect/Scope"
import type { LogCode } from "#sdk/internal/code-catalogue"
import { record, safeInteger } from "#sdk/internal/decode/primitives"
import { identifyPermitLimitMs, unsettledPermit } from "#sdk/internal/client/backoff"
import { memberRequestLimit, memberRequestWindowMs } from "#sdk/internal/member-chunks"
import { SupervisorError } from "#sdk/supervisor"
import type { ChildSlot } from "./assignments.js"
import type { CoordinatorPermit } from "./options.js"
import { grantAcknowledgementMs, hasExactKeys, positiveTimer } from "./protocol.js"

interface IdentifyRequest {
    readonly slot: ChildSlot
    readonly generation: number
    readonly requestId: number
    readonly shardId: number
}

/** A member request counted against Fluxer's account limit, from its grant or from when it reached a socket */
interface CountedMemberRequest {
    readonly at: number
    /** The child request holding a granted slot that it has not reported as sent or withdrawn */
    readonly holder?: { readonly slot: ChildSlot; readonly generation: number; readonly requestId: number }
}

interface OutstandingIdentify extends IdentifyRequest {
    /** Acknowledgement deadline, set once the grant is sent */
    timer: ReturnType<typeof setTimeout> | undefined
    /** Aborts the identify coordinator's permit while the parent still waits for it */
    permit: AbortController | undefined
    /** Ends a permit call that never settles, which would keep every child waiting */
    permitTimer: ReturnType<typeof setTimeout> | undefined
    /** Running Effect fiber for an Effect-native identify coordinator permit */
    fiber: Fiber.Fiber<unknown, unknown> | undefined
    /** Set only when this supervisor aborts the permit (cancel, disconnect, exit or shutdown), never on self-interruption */
    cancelledBySupervisor: boolean
    stalled: boolean
}

export interface CoordinatorLogEntry {
    readonly level: "info" | "warn" | "error"
    readonly code: LogCode
    readonly message: string
    readonly slot: ChildSlot | undefined
    readonly error?: unknown
    readonly origin?: "application"
    readonly fields?: Record<string, string | number | boolean | null>
}

export interface CoordinatorHost {
    readonly isStoppingOrFailed: () => boolean
    readonly isResharding: () => boolean
    readonly minimumSpacingMs: () => number
    readonly coordinator: () => CoordinatorPermit | undefined
    readonly context?: () => Context.Context<never> | undefined
    readonly slots: () => readonly ChildSlot[]
    readonly send: (slot: ChildSlot, message: object) => boolean
    readonly fail: (error: SupervisorError) => void
    readonly requestStop: (slot: ChildSlot) => void
    readonly log: (entry: CoordinatorLogEntry) => void
}

/** Owns Identify pacing, global rate-limit pause relay and the account-wide member request window for one supervisor */
export class SupervisorCoordinator {
    readonly #host: CoordinatorHost
    #pending: IdentifyRequest[] = []
    #outstanding: OutstandingIdentify | undefined
    #lastIdentifyAt = -Infinity
    #grantTimer: ReturnType<typeof setTimeout> | undefined
    /** Host time at which the latest global rate-limit pause a child reported ends. Fluxer pauses the whole account */
    #globalPauseUntil = 0
    /**
     * Member requests of every child counted against Fluxer's account limit, oldest first. Only the latest
     * memberRequestLimit decide admission, so no more are kept
     */
    #memberRequests: CountedMemberRequest[] = []

    constructor(host: CoordinatorHost) {
        this.#host = host
    }

    /** Remaining milliseconds of any active global rate-limit pause to forward to a newly started child */
    globalPauseRemainingMs(): number {
        return Math.ceil(this.#globalPauseUntil - performance.now())
    }

    /**
     * Handle a child message about Fluxer's account-wide limits, in every supervisor state. Returns false for any other
     * message, including a malformed one, which the caller then treats like other messages
     */
    handleAccountLimitMessage(slot: ChildSlot, generation: number, message: unknown): boolean {
        if (!record(message) || message.generation !== generation || !slot.hello) return false
        const { type, requestId } = message
        const request = safeInteger(requestId) && requestId >= 0 ? requestId : undefined
        const exact = (keys: readonly string[]) => hasExactKeys(message, ["type", "generation", ...keys])
        if (type === "globalPause" && exact(["waitMs"]) && positiveTimer(message.waitMs)) {
            this.#relayGlobalPause(slot, message.waitMs)
            return true
        }
        if (type === "memberRequest" && exact(["requestId"]) && request !== undefined) {
            const now = performance.now()
            this.#memberRequests = this.#memberRequests.filter(({ at }) => at > now - memberRequestWindowMs)
            if (this.#memberRequests.length >= memberRequestLimit) {
                const oldest = this.#memberRequests[this.#memberRequests.length - memberRequestLimit]!
                this.#host.send(slot, {
                    type: "memberDenied",
                    generation,
                    requestId: request,
                    retryAfterMs: Math.max(1, Math.ceil(oldest.at + memberRequestWindowMs - now)),
                })
                return true
            }
            this.#countMemberRequest({ at: now, holder: { slot, generation, requestId: request } })
            this.#host.send(slot, { type: "memberGrant", generation, requestId: request })
            return true
        }
        // A sent report without requestId is a member request that had no grant, such as one from gateway.send
        if (type === "memberSent" && (exact([]) || (exact(["requestId"]) && request !== undefined))) {
            if (request !== undefined) this.#releaseMemberRequest(slot, generation, request)
            this.#countMemberRequest({ at: performance.now() })
            return true
        }
        if (type === "memberWithdrawn" && exact(["requestId"]) && request !== undefined) {
            this.#releaseMemberRequest(slot, generation, request)
            return true
        }
        return false
    }

    /** Handle a child's identify, cancel or sent message. Returns false for any other message */
    handleIdentifyMessage(slot: ChildSlot, generation: number, message: Record<string, unknown>): boolean {
        return (
            this.#identifyRequestMessage(slot, generation, message) ||
            this.#identifyCancelMessage(slot, generation, message) ||
            this.#identifySentMessage(slot, generation, message)
        )
    }

    /** Cancel queued identify requests and abort any in-flight coordinator permit when a child loses IPC */
    onChildDisconnected(slot: ChildSlot, generation: number) {
        this.#pending = this.#pending.filter((request) => request.slot !== slot || request.generation !== generation)
        if (this.#outstanding?.slot === slot && this.#outstanding.generation === generation) {
            if (this.#outstanding.timer) clearTimeout(this.#outstanding.timer)
            this.#abortPermit(this.#outstanding)
        }
    }

    /** Release pending identify requests and re-count held member slots once a child's exit is verified */
    onChildExited(slot: ChildSlot, generation: number) {
        this.#pending = this.#pending.filter((request) => request.slot !== slot || request.generation !== generation)
        if (this.#outstanding?.slot === slot && this.#outstanding.generation === generation) {
            this.clearOutstanding()
            // The child might have sent after the parent lost IPC, so start a fresh full interval only after verified exit
            this.#lastIdentifyAt = performance.now()
        }
        // A granted member request the child never reported may have reached Fluxer just before the exit, so it counts
        // from the exit
        const exited = ({ holder }: CountedMemberRequest) => holder?.slot === slot && holder.generation === generation
        const held = this.#memberRequests.filter(exited).length
        this.#memberRequests = this.#memberRequests.filter((request) => !exited(request))
        for (let index = 0; index < held; index++) this.#countMemberRequest({ at: performance.now() })
    }

    /** Pause new identify grants during a reshard while keeping an already-granted identify outstanding */
    onReshardStart() {
        if (this.#grantTimer) clearTimeout(this.#grantTimer)
        this.#grantTimer = undefined
        this.#pending = []
        // A granted Identify can still reach Fluxer before its child stops. It stays outstanding until the child reports
        // it sent or exits, so the larger plan's first Identify keeps the spacing after it
        if (this.#outstanding?.timer === undefined) this.clearOutstanding()
    }

    /** Stop scheduling grants and abort any waiting permit when shutdown begins */
    onShutdownStart() {
        if (this.#grantTimer) clearTimeout(this.#grantTimer)
        this.#grantTimer = undefined
        this.#pending = []
        if (this.#outstanding?.timer) clearTimeout(this.#outstanding.timer)
        if (this.#outstanding) this.#abortPermit(this.#outstanding)
    }

    clearOutstanding() {
        if (!this.#outstanding) return
        if (this.#outstanding.timer) clearTimeout(this.#outstanding.timer)
        this.#abortPermit(this.#outstanding)
        this.#outstanding = undefined
    }

    #abortPermit(outstanding: OutstandingIdentify) {
        outstanding.cancelledBySupervisor = true
        clearTimeout(outstanding.permitTimer)
        outstanding.permit?.abort()
        const fiber = outstanding.fiber
        outstanding.fiber = undefined
        if (fiber) Effect.runFork(Fiber.interrupt(fiber))
    }

    scheduleGrant() {
        if (this.#grantTimer || this.#outstanding || this.#host.isStoppingOrFailed() || this.#pending.length === 0)
            return
        const delay = Math.max(0, this.#lastIdentifyAt + this.#host.minimumSpacingMs() - performance.now())
        if (delay === 0) return this.#grant()
        this.#grantTimer = setTimeout(() => {
            this.#grantTimer = undefined
            this.scheduleGrant()
        }, Math.ceil(delay))
    }

    /** Queue a child's request to identify. Returns false for any other message */
    #identifyRequestMessage(slot: ChildSlot, generation: number, message: Record<string, unknown>): boolean {
        if (!(
            message.type === "identify" &&
            hasExactKeys(message, ["type", "generation", "requestId", "shardId"]) &&
            safeInteger(message.requestId) &&
            message.requestId >= 0 &&
            safeInteger(message.shardId) &&
            slot.hello &&
            slot.ready &&
            slot.configuration.assignment.shardIds.includes(message.shardId)
        ))
            return false
        // Every child stops during a reshard, so its request stays unanswered until stopping withdraws it
        if (this.#host.isResharding()) return true
        if (
            this.#pending.some(
                (request) =>
                    request.slot === slot &&
                    request.generation === generation &&
                    request.requestId === message.requestId,
            ) ||
            (this.#outstanding?.slot === slot &&
                this.#outstanding.generation === generation &&
                this.#outstanding.requestId === message.requestId)
        ) {
            this.#host.fail(new SupervisorError(slot.configuration.id, "protocol"))
            return true
        }
        this.#pending.push({ slot, generation, requestId: message.requestId, shardId: message.shardId })
        this.scheduleGrant()
        return true
    }

    /** Withdraw a child's identify request. Returns false for any other message */
    #identifyCancelMessage(slot: ChildSlot, generation: number, message: Record<string, unknown>): boolean {
        if (!(
            message.type === "cancel" &&
            hasExactKeys(message, ["type", "generation", "requestId"]) &&
            safeInteger(message.requestId) &&
            message.requestId >= 0
        ))
            return false
        if (
            this.#outstanding?.slot === slot &&
            this.#outstanding.generation === generation &&
            this.#outstanding.requestId === message.requestId
        ) {
            if (this.#outstanding.stalled) return true
            this.clearOutstanding()
            this.#host.send(slot, { type: "cancelled", generation, requestId: message.requestId })
            this.scheduleGrant()
            return true
        }
        this.#pending = this.#pending.filter(
            (request) =>
                !(
                    request.slot === slot &&
                    request.generation === generation &&
                    request.requestId === message.requestId
                ),
        )
        this.#host.send(slot, { type: "cancelled", generation, requestId: message.requestId })
        return true
    }

    /** Complete the identify a child reports as sent. Returns false for any other message */
    #identifySentMessage(slot: ChildSlot, generation: number, message: Record<string, unknown>): boolean {
        if (!(
            message.type === "sent" &&
            hasExactKeys(message, ["type", "generation", "requestId"]) &&
            safeInteger(message.requestId) &&
            this.#outstanding?.slot === slot &&
            this.#outstanding.generation === generation &&
            this.#outstanding.requestId === message.requestId &&
            // A send before the grant, while the coordinator is still deciding, is a protocol failure
            this.#outstanding.timer !== undefined
        ))
            return false
        if (this.#outstanding.stalled) return true
        this.clearOutstanding()
        this.#lastIdentifyAt = performance.now()
        this.scheduleGrant()
        return true
    }

    /** Record a global pause one child learned and pass it to every other child, unless a running pause ends later */
    #relayGlobalPause(source: ChildSlot, waitMs: number) {
        const until = performance.now() + waitMs
        if (until <= this.#globalPauseUntil) return
        this.#globalPauseUntil = until
        for (const slot of this.#host.slots())
            if (slot !== source && slot.hello && slot.child?.connected && !slot.disconnectTimer)
                this.#host.send(slot, { type: "globalPause", generation: slot.generation, waitMs })
    }

    /** Count a member request as the latest, keeping only the latest memberRequestLimit */
    #countMemberRequest(request: CountedMemberRequest) {
        this.#memberRequests.push(request)
        if (this.#memberRequests.length > memberRequestLimit) this.#memberRequests.shift()
    }

    /** Stop counting a child's granted request from its grant. It has been withdrawn, or is counted again as sent */
    #releaseMemberRequest(slot: ChildSlot, generation: number, requestId: number) {
        const index = this.#memberRequests.findIndex(
            ({ holder }) => holder?.slot === slot && holder.generation === generation && holder.requestId === requestId,
        )
        if (index !== -1) this.#memberRequests.splice(index, 1)
    }

    #grant() {
        if (this.#host.isStoppingOrFailed() || this.#outstanding) return
        while (this.#pending.length) {
            const request = this.#pending.shift()!
            if (request.slot.child === undefined || request.slot.generation !== request.generation) continue
            const outstanding: OutstandingIdentify = {
                ...request,
                timer: undefined,
                permit: undefined,
                permitTimer: undefined,
                fiber: undefined,
                cancelledBySupervisor: false,
                stalled: false,
            }
            this.#outstanding = outstanding
            const coordinator = this.#host.coordinator()
            if (coordinator) this.#askCoordinator(outstanding, coordinator)
            else this.#sendGrant(outstanding)
            return
        }
    }

    /**
     * Wait for the application coordinator before granting. The request stays outstanding meanwhile, so no other child
     * is granted, and a cancel, exit or shutdown aborts the permit signal and interrupts any Effect fiber
     */
    #askCoordinator(outstanding: OutstandingIdentify, coordinator: CoordinatorPermit) {
        const controller = new AbortController()
        outstanding.permit = controller
        outstanding.permitTimer = setTimeout(() => {
            controller.abort()
            this.#rejectCoordinator(outstanding, unsettledPermit())
        }, identifyPermitLimitMs)
        const slot = outstanding.slot
        const totalShards = slot.configuration.assignment.totalShards
        let returned: unknown
        try {
            returned = coordinator(outstanding.shardId, totalShards, controller.signal)
        } catch (error) {
            queueMicrotask(() => this.#rejectCoordinator(outstanding, error))
            return
        }
        if (outstanding.cancelledBySupervisor || this.#outstanding !== outstanding) return
        if (Effect.isEffect(returned)) {
            const rawContext = this.#host.context?.()
            const context = rawContext ? Context.omit(Scope.Scope)(rawContext) : undefined
            const effect = Effect.scoped(
                (returned as Effect.Effect<unknown, unknown, never>).pipe(
                    Effect.onInterrupt(() => Effect.sync(() => controller.abort())),
                ),
            )
            const fiber = (context ? Effect.runForkWith(context) : Effect.runFork)(effect)
            if (outstanding.cancelledBySupervisor || this.#outstanding !== outstanding) {
                Effect.runFork(Fiber.interrupt(fiber))
                return
            }
            outstanding.fiber = fiber
            fiber.addObserver((exit) => {
                if (outstanding.fiber === fiber) outstanding.fiber = undefined
                if (outstanding.cancelledBySupervisor || this.#outstanding !== outstanding) return
                if (Exit.isSuccess(exit)) {
                    this.#permitSettled(outstanding)
                    this.#sendGrant(outstanding)
                    return
                }
                const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
                const error = failure?._tag === "Fail" ? failure.error : Cause.squash(exit.cause)
                this.#rejectCoordinator(outstanding, error)
            })
            return
        }
        Promise.resolve(returned).then(
            () => {
                if (outstanding.cancelledBySupervisor || this.#outstanding !== outstanding) return
                this.#permitSettled(outstanding)
                this.#sendGrant(outstanding)
            },
            (error: unknown) => {
                this.#rejectCoordinator(outstanding, error)
            },
        )
    }

    #permitSettled(outstanding: OutstandingIdentify) {
        clearTimeout(outstanding.permitTimer)
        outstanding.permitTimer = undefined
        outstanding.permit = undefined
    }

    #rejectCoordinator(outstanding: OutstandingIdentify, error: unknown) {
        // A rejection after this supervisor aborted the permit answers its own cancellation
        if (outstanding.cancelledBySupervisor || this.#outstanding !== outstanding) return
        this.#permitSettled(outstanding)
        const slot = outstanding.slot
        this.#host.log({
            level: "error",
            code: "supervisor.identifyPermitFailed",
            message: `The identify coordinator (identify.coordinator) failed to grant shard ${outstanding.shardId} permission to start a new session, so child ${slot.configuration.id} retries the connection as after a network failure`,
            slot,
            error,
            origin: "application",
            fields: { shardId: outstanding.shardId },
        })
        this.clearOutstanding()
        this.#host.send(slot, {
            type: "denied",
            generation: outstanding.generation,
            requestId: outstanding.requestId,
        })
        this.scheduleGrant()
    }

    #sendGrant(outstanding: OutstandingIdentify) {
        outstanding.timer = setTimeout(() => {
            if (this.#outstanding === outstanding) {
                outstanding.stalled = true
                this.#host.log({
                    level: "warn",
                    code: "supervisor.identifyUnacknowledged",
                    message: `Child ${outstanding.slot.configuration.id} did not confirm its permission to start a new session on shard ${outstanding.shardId} within ${grantAcknowledgementMs} ms, so the supervisor stops it`,
                    slot: outstanding.slot,
                    fields: { shardId: outstanding.shardId },
                })
                this.#host.requestStop(outstanding.slot)
            }
        }, grantAcknowledgementMs)
        if (
            !this.#host.send(outstanding.slot, {
                type: "grant",
                generation: outstanding.generation,
                requestId: outstanding.requestId,
            })
        )
            this.#host.requestStop(outstanding.slot)
    }
}
