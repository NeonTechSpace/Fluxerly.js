/**
 * Member chunk streams: One active guild member request per client with bounded unread batches.
 * Admission: Fluxer silently discards member requests past 12 per account in a rolling 10-second window, so the client
 * refuses a request that would be its 13th sent in the last 11 seconds instead of letting it time out. Only requests that
 * reached the socket count. A supervised child asks its parent instead, which keeps one window for all its children, and
 * uses its own window only when the parent does not answer. Other processes and other accounts' requests in a busy
 * community are not tracked.
 * Invariant: A stream fails only for a connection gap on its shard or client closure, releases local intake on failure, and
 * publishes no cache or event data. Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { randomUUID } from "node:crypto"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Stream from "effect/Stream"
import type { OperationOptions } from "#sdk/client"
import { ClientClosedError } from "#sdk/errors"
import { InputValidationFailure, inputValidationFailure, unsupportedKeyFailure } from "#sdk/input-validation"
import { MemberChunkError, type MemberChunk, type MemberChunkFailure } from "#sdk/member-chunks"
import { GatewayRequestBudget } from "./gateway-requests.js"
import type { InternalSubmission } from "./gateway/commands.js"
import { decodeMember } from "./guilds.js"
import { fieldsOnce, gatewayIdentifier, inputGatewayId, record, snapshotArray } from "./decode/primitives.js"
import { readCaller, suspendMarked, thrownCause } from "./defects.js"
import { decodePresenceUpdate } from "./presence.js"
import { maxClientPayloadBytes, Opcode } from "./protocol/gateway.js"
import type { LogicalScheduler, LogicalTimer } from "./logical-scheduler.js"
import type { ClientLogger } from "./logging.js"

const positive = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0

/** Member requests Fluxer accepts per account in its rolling 10-second window */
export const memberRequestLimit = 12
/** Fluxer's window plus one second, so network and processing delay cannot leave Fluxer counting a request the client has stopped counting */
export const memberRequestWindowMs = 11_000

/** A supervisor's answer to a child that asks for an account-wide member request slot */
export type MemberRequestSlot =
    | {
          readonly kind: "granted"
          /** Report that the request reached the socket, so the parent counts it from now */
          readonly sent: () => void
          /** Free the slot of a request that will not be sent. Does nothing after sent */
          readonly withdraw: () => void
      }
    | { readonly kind: "refused"; readonly retryAfterMs: number }
    /** The parent did not answer, so the child's own window decides */
    | { readonly kind: "unreachable" }

/** Member request admission shared by the children of one supervisor */
export interface MemberRequestGate {
    /** Ask the parent for a slot before a member stream sends its request */
    readonly request: () => Effect.Effect<MemberRequestSlot>
    /** Report a member request that reached the socket without a granted slot, such as one from gateway.send */
    readonly sent: () => void
}

interface Settings {
    readonly guildId: string
    readonly presences: boolean
    readonly userIds?: readonly string[]
    readonly maximumMembers: number
    readonly timeoutMs: number
    readonly maxPendingBytes: number
    readonly payload: Readonly<Record<string, unknown>>
}

interface MemberSelection {
    readonly userIds?: readonly string[]
    readonly maximumMembers: number
    readonly selection: Record<string, unknown>
}

/** Validate which members a request selects: Every member, listed user IDs or a text query */
function memberSelection(
    all: unknown,
    userIdsInput: unknown,
    text: unknown,
    limitInput: unknown,
): MemberSelection | InputValidationFailure {
    if (all !== undefined && all !== true)
        return inputValidationFailure("query.all", "allowedValue", "The query.all option must be true when supplied")
    if (all === true) {
        if (userIdsInput !== undefined || text !== undefined || limitInput !== undefined)
            return inputValidationFailure("query", "relationship", "Use all or one explicit selection, not both")
        return { maximumMembers: 100_000, selection: { query: "", limit: 0 } }
    }
    if (userIdsInput !== undefined) {
        if (text !== undefined || limitInput !== undefined)
            return inputValidationFailure("query", "relationship", "Use userIds or a text query, not both")
        if (!Array.isArray(userIdsInput))
            return inputValidationFailure(
                "query.userIds",
                "type",
                "The query.userIds list must be an array of canonical user IDs",
            )
        // Copy once and validate the copy, so the validated IDs are the ones requested
        const copied = snapshotArray(userIdsInput, 100)
        if (copied === undefined || copied.length < 1)
            return inputValidationFailure(
                "query.userIds",
                "length",
                "The query.userIds list must contain from 1 through 100 user IDs",
            )
        // The kept list holds the trimmed IDs, and uniqueness is checked on them
        const trimmed = copied.map(inputGatewayId)
        if (!trimmed.every((id) => id !== undefined))
            return inputValidationFailure(
                "query.userIds",
                "format",
                "Each ID must be a canonical positive decimal string no greater than 9223372036854775807, because JavaScript numbers cannot hold Fluxer IDs exactly",
            )
        const userIds = Object.freeze(trimmed)
        if (new Set(userIds).size !== userIds.length)
            return inputValidationFailure(
                "query.userIds",
                "unique",
                "The query.userIds list must not contain duplicate user IDs",
            )
        return { userIds, maximumMembers: userIds.length, selection: { user_ids: userIds } }
    }
    if (text !== undefined) {
        if (typeof text !== "string")
            return inputValidationFailure("query.query", "type", "The query.query value must be a string when supplied")
        if (text.length > 4_096)
            return inputValidationFailure(
                "query.query",
                "length",
                "The query.query value must contain at most 4,096 UTF-16 code units",
            )
        if (!text.isWellFormed())
            return inputValidationFailure(
                "query.query",
                "format",
                "The query.query value must be a well-formed Unicode string",
            )
        const limit = limitInput === undefined ? 25 : limitInput
        if (typeof limit !== "number")
            return inputValidationFailure(
                "query.limit",
                "type",
                "The query.limit option must be an integer when supplied",
            )
        if (!positive(limit) || limit > 100)
            return inputValidationFailure(
                "query.limit",
                "range",
                "The query.limit option must be an integer from 1 through 100",
            )
        return { maximumMembers: limit, selection: { query: text, limit } }
    }
    if (limitInput !== undefined)
        return inputValidationFailure("query", "relationship", "The query.limit option requires a text query")
    return inputValidationFailure(
        "query",
        "required",
        "The query object must select all members, user IDs, or a text query",
    )
}

/** Validate one request, reading each caller query and option field once so the validated value is the one sent */
function settings(rawGuildId: unknown, query: unknown, options: unknown): Settings | InputValidationFailure {
    const guildId = inputGatewayId(rawGuildId)
    if (guildId === undefined)
        return inputValidationFailure(
            "guildId",
            "format",
            "The guildId must be a canonical positive decimal string no greater than 9223372036854775807, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    if (!record(query))
        return inputValidationFailure("query", "type", "The query value must be a member-chunk query object")
    const unsupported = unsupportedKeyFailure(
        query,
        ["all", "userIds", "query", "limit", "presences"],
        "query",
        "the member chunk query",
    )
    if (unsupported) return unsupported
    const field = fieldsOnce(query)
    const presencesInput = field("presences")
    if (presencesInput !== undefined && typeof presencesInput !== "boolean")
        return inputValidationFailure(
            "query.presences",
            "type",
            "The query.presences option must be a boolean when supplied",
        )
    const input = options === undefined ? {} : options
    if (!record(input))
        return inputValidationFailure("options", "type", "The options value must be an options object when supplied")
    const unsupportedOption = unsupportedKeyFailure(
        input,
        ["timeoutMs", "maxPendingBytes"],
        "options",
        "the member chunk options",
    )
    if (unsupportedOption) return unsupportedOption
    const timeoutInput = input.timeoutMs
    const maxPendingInput = input.maxPendingBytes
    const timeoutMs = timeoutInput === undefined ? 30_000 : timeoutInput
    const maxPendingBytes = maxPendingInput === undefined ? 4_194_304 : maxPendingInput
    if (typeof timeoutMs !== "number")
        return inputValidationFailure(
            "options.timeoutMs",
            "type",
            "The options.timeoutMs setting must be an integer number of milliseconds",
        )
    if (!positive(timeoutMs) || timeoutMs > 2_147_483_647)
        return inputValidationFailure(
            "options.timeoutMs",
            "range",
            "The options.timeoutMs setting must be an integer from 1 through 2,147,483,647 milliseconds",
        )
    if (typeof maxPendingBytes !== "number")
        return inputValidationFailure(
            "options.maxPendingBytes",
            "type",
            "The options.maxPendingBytes setting must be a positive safe integer number of bytes",
        )
    if (!positive(maxPendingBytes))
        return inputValidationFailure(
            "options.maxPendingBytes",
            "range",
            "The options.maxPendingBytes setting must be a positive safe integer number of bytes",
        )
    const presences = presencesInput === true
    const all = field("all")
    const userIdsInput = field("userIds")
    const text = field("query")
    const limitInput = field("limit")
    const selected = memberSelection(all, userIdsInput, text, limitInput)
    if (selected instanceof InputValidationFailure) return selected
    const { userIds, maximumMembers, selection } = selected
    const payload = Object.freeze({ guild_id: guildId, ...selection, presences })
    // Op8 nonces are at most 32 bytes, unlike count nonces. Reject frames the gateway would close as oversized
    if (
        Buffer.byteLength(
            JSON.stringify({ op: Opcode.requestGuildMembers, d: { ...payload, nonce: "0".repeat(32) } }),
        ) > maxClientPayloadBytes
    )
        return inputValidationFailure("query", "size", "The encoded gateway request must not exceed 16,384 bytes")
    return { guildId, presences, ...(userIds ? { userIds } : {}), maximumMembers, timeoutMs, maxPendingBytes, payload }
}

/** The fields of a member chunk frame that receive checked before reading its members */
type ChunkFrame = Record<string, unknown> & {
    readonly chunk_index: number
    readonly chunk_count: number
    readonly members: readonly unknown[]
}

/** Validate a chunk's presences against its members, returning undefined when any presence is invalid */
function chunkPresences(
    raw: unknown,
    config: Settings,
    memberCount: number,
    batchIds: ReadonlySet<string>,
): import("#sdk/events").PresenceUpdate[] | undefined {
    const presences: import("#sdk/events").PresenceUpdate[] = []
    if (!Array.isArray(raw)) return presences
    const presenceIds = new Set<string>()
    if (!config.presences || raw.length > memberCount) return undefined
    for (const item of raw) {
        if (!record(item) || (item.guild_id !== undefined && item.guild_id !== config.guildId)) return undefined
        const presence = decodePresenceUpdate({ ...item, guild_id: config.guildId })
        if (
            !presence ||
            !batchIds.has(presence.userId) ||
            presenceIds.has(presence.userId) ||
            presence.status === "offline" ||
            presence.status === "invisible"
        )
            return undefined
        presenceIds.add(presence.userId)
        presences.push(presence)
    }
    return presences
}

/** One stream's local intake, bounded unread batches and completion proof. No cache or event publication */
export class MemberChunkSource {
    #settings: Settings | undefined
    #queue: { readonly chunk: MemberChunk; readonly bytes: number }[] = []
    #bytes = 0
    #seen = new Set<string>()
    #nextIndex = 0
    #count: number | undefined
    #received = false
    #exit: Exit.Exit<void, MemberChunkFailure> | undefined
    #wake: (() => void) | undefined
    #timer: LogicalTimer | undefined
    #onRelease: (() => void) | undefined
    #release: (() => void) | undefined
    readonly #deadline: number

    constructor(
        readonly nonce: string,
        settings: Settings,
        private readonly logical: LogicalScheduler,
        release: () => void,
    ) {
        this.#settings = settings
        this.#release = release
        this.#deadline = this.#now() + settings.timeoutMs
    }

    #now() {
        return this.logical.now()
    }

    start() {
        this.#timer = this.logical.set(
            () => {
                this.#timer = undefined
                try {
                    if (!this.#expired() && !this.#exit && !this.#received) this.start()
                } catch (error) {
                    this.defect(error)
                }
            },
            Math.max(1, Math.ceil(this.#deadline - this.#now())),
            "member chunk stream",
        )
    }

    #expired() {
        if (this.#exit || this.#received || this.#now() < this.#deadline) return false
        this.fail(new MemberChunkError({ reason: "timeout" }))
        return true
    }

    #notify() {
        const wake = this.#wake
        this.#wake = undefined
        wake?.()
    }

    #end(exit: Exit.Exit<void, MemberChunkFailure>): Cause.Cause<never> {
        if (this.#exit) return Cause.empty
        this.#exit = exit
        this.logical.clear(this.#timer)
        this.#timer = undefined
        this.#queue.length = 0
        this.#bytes = 0
        this.#seen.clear()
        this.#settings = undefined
        const cleanup = [this.#release, this.#onRelease]
        this.#release = undefined
        this.#onRelease = undefined
        let defects = Cause.empty
        for (const release of cleanup) {
            try {
                release?.()
            } catch (error) {
                // Removing the caller signal listener is a marked read, so its throw is an application fault
                defects = Cause.combine(defects, thrownCause(error))
            }
        }
        if (Cause.hasDies(defects))
            this.#exit = Exit.failCause(Cause.combine(Exit.isFailure(exit) ? exit.cause : Cause.empty, defects))
        this.#notify()
        return defects
    }

    fail(error: MemberChunkFailure) {
        this.#end(Exit.fail(error))
    }
    defect(error: unknown) {
        this.#end(Exit.failCause(Cause.die(error)))
    }

    /** Default-only lifetime cancellation, including pauses between next calls. Cleanup defects join the terminal cause */
    bindSignal(signal: NonNullable<OperationOptions["signal"]>) {
        if (this.#exit) return
        const abort = () => this.#end(Exit.failCause(Cause.interrupt()))
        // Calling the caller signal is application code, so its throws are application faults
        this.#onRelease = () => readCaller(() => signal.removeEventListener("abort", abort))
        try {
            readCaller(() => signal.addEventListener("abort", abort, { once: true }))
            if (readCaller(() => signal.aborted)) abort()
        } catch (error) {
            this.#end(Exit.failCause(thrownCause(error)))
        }
    }

    close: Effect.Effect<void> = Effect.suspend(() => {
        const defects = this.#end(Exit.void)
        return Cause.hasDies(defects) ? Effect.failCause(defects) : Effect.void
    })

    next: Effect.Effect<MemberChunk | undefined, MemberChunkFailure> = Effect.suspend(() => {
        this.#expired()
        if (this.#exit)
            return Exit.isFailure(this.#exit) ? Effect.failCause(this.#exit.cause) : Effect.succeed(undefined)
        const item = this.#queue.shift()
        if (item) {
            this.#bytes -= item.bytes
            if (this.#received && this.#queue.length === 0) {
                const defects = this.#end(Exit.void)
                if (Cause.hasDies(defects)) return Effect.failCause(defects)
            }
            return Effect.succeed(item.chunk)
        }
        return Effect.callback<MemberChunk | undefined, MemberChunkFailure>((resume) => {
            const wake = () => resume(this.next)
            this.#wake = wake
            return Effect.sync(() => {
                if (this.#wake === wake) this.#wake = undefined
            })
        })
    }).pipe(
        Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) return Effect.void
            const defects = this.#end(exit)
            return Cause.hasDies(defects) ? Effect.failCause(defects) : Effect.void
        }),
    )

    /** Whether a frame is the next chunk of this stream, before its members are read */
    #validFrame(value: unknown, config: Settings): value is ChunkFrame {
        return !(
            !record(value) ||
            value.guild_id !== config.guildId ||
            !Number.isInteger(value.chunk_index) ||
            value.chunk_index !== this.#nextIndex ||
            !positive(value.chunk_count) ||
            value.chunk_count > Math.ceil(config.maximumMembers / 1_000) ||
            value.chunk_index >= value.chunk_count ||
            (this.#count !== undefined && value.chunk_count !== this.#count) ||
            !Array.isArray(value.members) ||
            value.members.length > 1_000 ||
            (value.members.length === 0 && (value.chunk_count !== 1 || value.chunk_index !== 0)) ||
            (value.presences !== undefined && !Array.isArray(value.presences))
        )
    }

    /** Decode a chunk's members, returning undefined when any member is invalid or was already delivered */
    #chunkMembers(raw: readonly unknown[], config: Settings) {
        const members: import("#sdk/guilds").GuildMember[] = []
        const batchIds = new Set<string>()
        for (const item of raw) {
            const member = decodeMember(item, config.guildId)
            if (
                !member ||
                !gatewayIdentifier(member.userId) ||
                this.#seen.has(member.userId) ||
                batchIds.has(member.userId) ||
                (config.userIds && !config.userIds.includes(member.userId))
            )
                return undefined
            batchIds.add(member.userId)
            members.push(member)
        }
        return { members, batchIds }
    }

    receive(value: unknown, bytes: number) {
        const config = this.#settings
        if (!config || this.#received || this.#expired()) return
        const invalid = () => this.fail(new MemberChunkError({ reason: "response" }))
        if (!this.#validFrame(value, config)) return invalid()
        if (!positive(bytes) || bytes > config.maxPendingBytes - this.#bytes)
            return this.fail(new MemberChunkError({ reason: "overflow" }))
        const batch = this.#chunkMembers(value.members, config)
        if (!batch) return invalid()
        const { members, batchIds } = batch
        if (this.#seen.size + members.length > config.maximumMembers) return invalid()
        const presences = chunkPresences(value.presences, config, members.length, batchIds)
        if (!presences) return invalid()
        for (const id of batchIds) this.#seen.add(id)
        this.#count = value.chunk_count
        this.#nextIndex++
        this.#received = this.#nextIndex === this.#count
        if (this.#received) {
            this.logical.clear(this.#timer)
            this.#timer = undefined
        }
        const chunk: MemberChunk = Object.freeze({
            guildId: config.guildId,
            index: value.chunk_index,
            count: value.chunk_count,
            members: Object.freeze(members),
            ...(config.presences ? { presences: Object.freeze(presences) } : {}),
            ...(this.#received && config.userIds
                ? { omittedUserIds: Object.freeze(config.userIds.filter((id) => !this.#seen.has(id))) }
                : {}),
        })
        this.#queue.push({ chunk, bytes })
        this.#bytes += bytes
        this.#notify()
    }

    rateLimited(value: unknown) {
        if (!this.#settings || this.#received || this.#expired()) return
        if (
            !record(value) ||
            !record(value.meta) ||
            value.meta.guild_id !== this.#settings.guildId ||
            typeof value.retry_after !== "number" ||
            !Number.isFinite(value.retry_after) ||
            value.retry_after <= 0 ||
            value.retry_after * 1_000 > Number.MAX_SAFE_INTEGER
        )
            return this.fail(new MemberChunkError({ reason: "response" }))
        this.fail(new MemberChunkError({ reason: "rateLimit", retryAfterMs: Math.ceil(value.retry_after * 1_000) }))
    }
}

type Sender = (
    payload: Readonly<Record<string, unknown>>,
    nonce: string,
    settled?: (sent: boolean) => void,
) => InternalSubmission

/** One admitted member stream per connection, sharing four local slots with count requests */
export class MemberChunkOwner {
    #senders = new Map<number, Sender>()
    #active: MemberChunkSource | undefined
    #activeShard: number | undefined
    #closed = false
    /**
     * Times this client's member requests reached a socket, oldest first. Each append keeps only the latest
     * memberRequestLimit within memberRequestWindowMs, the only ones that decide admission, and admission prunes again
     */
    #sentAt: number[] = []
    /** Whether a member request already fell back to this client's own window because the parent did not answer */
    #warnedLocal = false

    constructor(
        // oxlint-disable-next-line no-unused-private-class-members -- #admit reads this.budget inside an Effect.gen bound to this owner
        private readonly budget: GatewayRequestBudget,
        private readonly logical: LogicalScheduler,
        private readonly routeGuild: (guildId: string) => number | undefined = () => 0,
        /** The supervisor parent's account-wide admission, only in a supervised child */
        private readonly gate?: MemberRequestGate,
        private readonly logger?: ClientLogger,
    ) {}
    attach(sender: Sender, shardId = 0) {
        if (!this.#closed && Number.isSafeInteger(shardId) && shardId >= 0) this.#senders.set(shardId, sender)
    }
    detach(shardId?: number) {
        if (shardId === undefined) {
            this.#senders.clear()
            this.#active?.fail(new MemberChunkError({ reason: "connectionLost" }))
            return
        }
        if (!Number.isSafeInteger(shardId) || shardId < 0) return
        this.#senders.delete(shardId)
        if (this.#activeShard === shardId) this.#active?.fail(new MemberChunkError({ reason: "connectionLost" }))
    }
    close() {
        this.#closed = true
        this.#senders.clear()
        this.#active?.fail(new ClientClosedError())
    }
    receive(value: unknown, bytes: number) {
        if (record(value) && typeof value.nonce === "string" && value.nonce === this.#active?.nonce)
            this.#active.receive(value, bytes)
    }
    /**
     * Count a member request gateway.send handed to a socket, which Fluxer limits together with member streams, and
     * report it to a supervisor parent
     */
    countSent() {
        this.#countLocal()
        this.gate?.sent()
    }
    #countLocal() {
        const now = this.logical.now()
        this.#sentAt.push(now)
        while (this.#sentAt.length > memberRequestLimit || this.#sentAt[0]! <= now - memberRequestWindowMs)
            this.#sentAt.shift()
    }
    rateLimited(value: unknown) {
        if (
            record(value) &&
            value.opcode === Opcode.requestGuildMembers &&
            record(value.meta) &&
            typeof value.meta.nonce === "string" &&
            value.meta.nonce === this.#active?.nonce
        )
            this.#active.rateLimited(value)
    }

    open(guildId: string, query: unknown, options?: unknown): Effect.Effect<MemberChunkSource, MemberChunkFailure> {
        // Only reading the caller query and options is marked, so opening intake keeps SDK faults as SDK faults
        return suspendMarked(() => {
            if (this.#closed) return Effect.fail(new ClientClosedError())
            const config = readCaller(() => settings(guildId, query, options))
            return this.#open(config)
        })
    }

    #open(config: Settings | InputValidationFailure): Effect.Effect<MemberChunkSource, MemberChunkFailure> {
        if (config instanceof InputValidationFailure)
            return Effect.fail(new MemberChunkError({ reason: "input", inputValidation: config.detail }))
        const gate = this.gate
        // A request that fails locally anyway fails without asking the parent
        if (gate === undefined || !("sender" in this.#target(config))) return this.#admit(config, undefined)
        // Interruption while waiting withdraws the request, and once the parent answers, admission runs to its end so
        // a grant is either used or withdrawn
        return Effect.uninterruptibleMask((restore) =>
            restore(gate.request()).pipe(Effect.flatMap((slot) => this.#admit(config, slot))),
        )
    }

    /** The shard sender for a request, or why it cannot be opened now apart from the member request window */
    #target(config: Settings) {
        if (this.#closed) return new ClientClosedError()
        const shardId = this.routeGuild(config.guildId)
        const sender = shardId === undefined ? undefined : this.#senders.get(shardId)
        if (shardId === undefined || !sender) return new MemberChunkError({ reason: "notConnected" })
        if (this.#active) return new MemberChunkError({ reason: "busy" })
        return { shardId, sender }
    }

    /**
     * Open a stream with the parent's answer, or without one outside a supervisor. A refusal fails as the local window
     * does, and an unanswered request uses the local window
     */
    #admit(
        config: Settings,
        slot: MemberRequestSlot | undefined,
    ): Effect.Effect<MemberChunkSource, MemberChunkFailure> {
        return Effect.gen({ self: this }, function* () {
            const granted = slot?.kind === "granted" ? slot : undefined
            // The checks run again because the client could change while the parent answered
            const target = this.#target(config)
            if (!("sender" in target)) {
                granted?.withdraw()
                return yield* Effect.fail(target)
            }
            if (slot?.kind === "refused")
                return yield* Effect.fail(
                    new MemberChunkError({ reason: "rateLimit", retryAfterMs: slot.retryAfterMs }),
                )
            if (slot?.kind === "unreachable") this.#warnLocal()
            if (!granted) {
                const now = this.logical.now()
                while (this.#sentAt.length > 0 && this.#sentAt[0]! <= now - memberRequestWindowMs) this.#sentAt.shift()
                if (this.#sentAt.length >= memberRequestLimit)
                    return yield* Effect.fail(
                        new MemberChunkError({
                            reason: "rateLimit",
                            retryAfterMs: Math.max(1, Math.ceil(this.#sentAt[0]! + memberRequestWindowMs - now)),
                        }),
                    )
            }
            const release = this.budget.acquire()
            if (!release) {
                granted?.withdraw()
                return yield* Effect.fail(new MemberChunkError({ reason: "busy" }))
            }
            const { shardId, sender } = target
            let source: MemberChunkSource | undefined
            let withdraw: (() => void) | undefined
            try {
                source = new MemberChunkSource(randomUUID().replaceAll("-", ""), config, this.logical, () => {
                    if (this.#active === source) {
                        this.#active = undefined
                        this.#activeShard = undefined
                    }
                    withdraw?.()
                    withdraw = undefined
                    granted?.withdraw()
                    release()
                })
                this.#active = source
                this.#activeShard = shardId
                source.start()
                // A request withdrawn before transmission never reaches Fluxer, so only a sent one counts
                const submission = sender(config.payload, source.nonce, (sent) => {
                    if (!sent) return
                    this.#countLocal()
                    if (granted) granted.sent()
                    else this.gate?.sent()
                })
                if (typeof submission === "string") {
                    const error = new MemberChunkError({ reason: submission === "busy" ? "busy" : "connectionLost" })
                    source.fail(error)
                    return yield* Effect.fail(error)
                }
                withdraw = submission?.cancel
                return source
            } catch (error) {
                source?.defect(error)
                if (!source) {
                    release()
                    granted?.withdraw()
                }
                return yield* Effect.die(error)
            }
        })
    }

    /** Record once per client that the parent did not answer, so this client's own window decided */
    #warnLocal() {
        if (this.#warnedLocal) return
        this.#warnedLocal = true
        this.logger?.log({
            level: "warn",
            category: "supervisor",
            code: "supervisor.memberRequestsLocal",
            message:
                "The supervisor did not answer a request for a member request slot, so this child counted only its own member requests. Requests from other children are not counted then, and Fluxer drops a request past 12 per account in 10 seconds without an answer. Later requests still ask the supervisor first, and this record is not repeated",
        })
    }
}

/** Copy the default stream's options before opening intake, without giving native streams a signal contract */
export function memberChunkIterationOptions(value: unknown, signal: unknown) {
    const input = value === undefined ? {} : value
    if (!record(input))
        return inputValidationFailure("options", "type", "The options value must be an options object when supplied")
    const unsupported = unsupportedKeyFailure(
        input,
        ["timeoutMs", "maxPendingBytes", "signal"],
        "options",
        "the member chunk options",
    )
    if (unsupported) return unsupported
    // The default adapter validated the signal it read before this call
    return {
        request: { timeoutMs: input.timeoutMs, maxPendingBytes: input.maxPendingBytes },
        signal: signal as OperationOptions["signal"],
    }
}

export const memberChunkStream = (create: Effect.Effect<MemberChunkSource, MemberChunkFailure>) =>
    Stream.unwrap(
        Effect.gen(function* () {
            const source = yield* Effect.acquireRelease(create, (source) => source.close)
            return Stream.unfold(undefined, () =>
                source.next.pipe(
                    Effect.map((chunk) => (chunk === undefined ? undefined : ([chunk, undefined] as const))),
                ),
            )
        }),
    )
