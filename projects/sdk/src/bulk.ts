/**
 * Budget-bounded batch helpers for gateway member chunking and guild channel lookups, plus self-lockout-safe channel
 * permission overwrite helpers.
 * Import from `@neontechspace/fluxerly/bulk` for high-volume reads and safe channel permission locks
 *
 * @packageDocumentation
 */
// Invariant: Batch member reads serialize concurrent gateway streams per client via WeakMap and never classify unread
// IDs as missing. Channel permission denies pre-grant restorable bot member allow bits before denying `@everyone`, and
// restore clears target denies before cleaning up bot allow bits and empty 0n/0n overwrites.
// Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import { err, errAsync, ok, ResultAsync, type Result } from "neverthrow"
import type { GuildChannel, PermissionOverwrite } from "#sdk/channels"
import type { AuditedRequestOptions, OperationSignal, RequestOptions } from "#sdk/client"
import { errors } from "#sdk/error-tools"
import { CancelledError, ClientClosedError, ConfigurationError, SdkDefect } from "#sdk/errors"
import { Permissions, type GuildMember, type MemberReference } from "#sdk/guilds"
import { HelperError, permissionBits, type PermissionOverwriteBits } from "#sdk/helpers"
import { nowMs } from "#sdk/internal/clock"
import { inputGatewayId, inputId, integerInRange } from "#sdk/internal/decode/primitives"
import { withDeadline } from "#sdk/internal/effect-failures"
import { operationSignalError } from "#sdk/internal/operation-signal"
import { resolveOutcome } from "#sdk/internal/resolve-outcome"
import { MemberChunkError, type MemberChunk, type MemberChunkOptions, type MemberChunkQuery } from "#sdk/member-chunks"
import type { PermissionTarget } from "#sdk/permissions"
import type { SelfUser } from "#sdk/users"

const memberChunkMaxBatchSize = 100
const defaultMemberBatchBudgetMs = 30_000
const minMemberRateLimitRetryDelayMs = 50
const maxConsecutiveMemberRateLimitRetries = 8
const defaultChannelFallbackConcurrency = 4
const maxWritableOverwriteBits = (1n << 63n) - 1n
const defaultRestorableBotBits = Permissions.ViewChannel | Permissions.SendMessages | Permissions.ManageRoles

/** Per-client FIFO mutex tails serializing concurrent gateway `members.iterateChunks` streams */
const memberChunkQueues = new WeakMap<object, Promise<void>>()
const effectMemberChunkQueues = new WeakMap<object, Semaphore.Semaphore>()

/**
 * Async call return accepted from a Fluxerly default client or a plain structural adapter.
 * A client call rejected with `SdkDefect` rejects the entire operation, even when partial results are allowed
 *
 * @category Guilds and members
 */
export type BulkAsyncOutcome<T, E = unknown> =
    ResultAsync<T, E> | PromiseLike<Result<T, E>> | Result<T, E> | PromiseLike<T> | T

/**
 * Minimal structural client accepted by {@link fetchMembersBatch}, satisfied by Fluxerly's default Client and
 * lightweight adapters
 *
 * @category Guilds and members
 */
export interface MembersBatchClient<EChunk = unknown, EFetch = EChunk> {
    /** Member gateway and optional REST lookup methods */
    readonly members: {
        /** Stream gateway member chunks for explicit user IDs */
        iterateChunks(
            guildId: string,
            query: MemberChunkQuery,
            options?: MemberChunkOptions & { readonly signal?: OperationSignal },
        ): AsyncIterable<Result<MemberChunk, EChunk>>
        /** Optional per-ID REST member fetch used when `fallbackToRest` is enabled */
        fetch?(
            member: MemberReference,
            options?: RequestOptions & { readonly signal?: OperationSignal },
        ): BulkAsyncOutcome<GuildMember, EFetch>
    }
}

/**
 * Minimal client for {@link fetchMembersBatchEffect}, satisfied by Fluxerly's Effect Client
 *
 * @category Guilds and members
 */
export interface MembersBatchEffectClient<EChunk = unknown, EFetch = EChunk> {
    /** Member gateway and optional REST lookup methods */
    readonly members: {
        /** Stream gateway member chunks for explicit user IDs in the calling fiber */
        iterateChunks(
            guildId: string,
            query: MemberChunkQuery,
            options?: MemberChunkOptions,
        ): Stream.Stream<MemberChunk, EChunk>
        /** Optional per-ID REST member fetch used when `fallbackToRest` is enabled */
        fetch?(member: MemberReference, options?: RequestOptions): Effect.Effect<GuildMember, EFetch>
    }
}

/**
 * Options for {@link fetchMembersBatch} and {@link fetchMembersBatchEffect}.
 * All durations are integer milliseconds from 1 through 2,147,483,647
 *
 * @category Options
 */
export interface FetchMembersBatchOptions {
    /** Total time budget in milliseconds across queuing, gateway chunks, rate-limit sleeps and REST fallbacks. Default 30,000 */
    readonly budgetMs?: number
    /** Per-request gateway timeout ceiling, defaulting to the remaining budget */
    readonly chunkTimeoutMs?: number
    /** Per-ID REST timeout ceiling, defaulting to the remaining budget */
    readonly restTimeoutMs?: number
    /** Try one REST read per unresolved ID from completed or partial gateway replies when fetch is available. Default false */
    readonly fallbackToRest?: boolean
    /** Request visible presences alongside gateway member chunks. Default false */
    readonly presences?: boolean
    /** Cancel a default API call, including its queue and rate-limit waits */
    readonly signal?: OperationSignal
    /** Optional default API clock in milliseconds for the deadline and observation times. Defaults to Date.now */
    readonly now?: () => number
    /** Optional default API sleep function for rate-limit waits, defaulting to a signal-aware timer */
    readonly sleep?: (ms: number, signal?: OperationSignal) => Promise<void>
}

/**
 * Outcome returned by {@link fetchMembersBatch} and {@link fetchMembersBatchEffect}.
 * Every distinct requested ID appears in exactly one of members, missingIds or unknownIds
 *
 * @category Guilds and members
 */
export interface FetchMembersBatchResult {
    /** Resolved community members keyed by decimal user ID */
    readonly members: ReadonlyMap<string, GuildMember>
    /** Milliseconds at receipt of each member or confirmed absence, keyed by user ID. Uses Unix time unless a custom clock is supplied. Unknown IDs have no entry */
    readonly observedAt: ReadonlyMap<string, number>
    /** User IDs confirmed absent by an HTTP 404 `UNKNOWN_MEMBER` from REST. Gateway omission alone never confirms absence */
    readonly missingIds: readonly string[]
    /** User IDs still unresolved after omissions, request failures or budget expiry */
    readonly unknownIds: readonly string[]
    /** True if a request timed out, the budget expired or a required retry delay would consume the remaining budget */
    readonly timedOut: boolean
}

/**
 * Minimal structural client accepted by {@link fetchChannelsBatch}, satisfied by Fluxerly's default Client and
 * lightweight adapters
 *
 * @category Channels
 */
export interface ChannelsBatchClient<E = unknown> {
    /** Channel lookup methods */
    readonly channels: {
        /** Fetch one community channel or thread by decimal ID */
        fetch(
            channelId: string,
            options?: RequestOptions & { readonly signal?: OperationSignal },
        ): BulkAsyncOutcome<GuildChannel, E>
        /** Fetch all visible non-thread channels in one community */
        fetchAll(
            guildId: string,
            options?: RequestOptions & { readonly signal?: OperationSignal },
        ): BulkAsyncOutcome<readonly GuildChannel[], E>
    }
}

/**
 * Minimal structural Effect client accepted by {@link fetchChannelsBatchEffect}, satisfied by Fluxerly's Effect Client
 *
 * @category Channels
 */
export interface ChannelsBatchEffectClient<E = unknown> {
    /** Channel lookup methods */
    readonly channels: {
        /** Fetch one community channel or thread by decimal ID */
        fetch(channelId: string, options?: RequestOptions): Effect.Effect<GuildChannel, E>
        /** Fetch all visible non-thread channels in one community */
        fetchAll(guildId: string, options?: RequestOptions): Effect.Effect<readonly GuildChannel[], E>
    }
}

/**
 * Options for {@link fetchChannelsBatch} and {@link fetchChannelsBatchEffect}
 *
 * @category Options
 */
export interface FetchChannelsBatchOptions extends RequestOptions {
    /** Maximum concurrent per-ID fallback `channels.fetch` calls for threads or channels absent from `fetchAll`, 1 through 16, default 4 */
    readonly concurrency?: number
    /**
     * Fall back to bounded-concurrency per-ID `channels.fetch` calls when `channels.fetchAll` fails for a reason other
     * than cancellation, client closure or `UNKNOWN_GUILD` 404. Defaults to true
     */
    readonly fallbackToIndividual?: boolean
    /** Optional cancellation signal for default-API calls */
    readonly signal?: OperationSignal
}

/**
 * Frozen outcome returned by {@link fetchChannelsBatch} and {@link fetchChannelsBatchEffect}
 *
 * @category Channels
 */
export interface FetchChannelsBatchResult<E = unknown> {
    /** Resolved channels and threads from the requested community, keyed by decimal channel ID */
    readonly channels: ReadonlyMap<string, GuildChannel>
    /** Requested channel IDs that Fluxer answered with HTTP 404 `UNKNOWN_CHANNEL`. That covers deleted channels and channels
     * the bot cannot view, so an ID here can work again once someone grants View Channel
     */
    readonly missingIds: readonly string[]
    /** Requested channel IDs whose per-ID fallback fetch failed with another error */
    readonly failed: ReadonlyMap<string, E>
}

/**
 * Minimal structural client accepted by {@link safeDenyChannelPermissions} and {@link restoreChannelPermissions},
 * satisfied by Fluxerly's default Client and lightweight adapters
 *
 * @category Roles and permissions
 */
export interface SafeOverwriteClient<EChannel = unknown, EMember = EChannel, EUser = EChannel, EPerm = EChannel> {
    /** Channel read and overwrite mutation methods */
    readonly channels: {
        /** Fetch current channel overwrites */
        fetch(
            channelId: string,
            options?: RequestOptions & { readonly signal?: OperationSignal },
        ): BulkAsyncOutcome<GuildChannel, EChannel>
        /** Replace one role or member permission overwrite */
        setPermissionOverwrite(
            channelId: string,
            input: PermissionOverwrite,
            options?: AuditedRequestOptions & { readonly signal?: OperationSignal },
        ): BulkAsyncOutcome<void, EChannel>
        /** Remove one role or member permission overwrite */
        removePermissionOverwrite(
            channelId: string,
            targetId: string,
            options?: AuditedRequestOptions & { readonly signal?: OperationSignal },
        ): BulkAsyncOutcome<void, EChannel>
    }
    /** Optional bot user lookup used when `options.botUserId` is omitted */
    readonly users?: {
        /** Return the READY bot account snapshot when available */
        getSelf?(): Pick<SelfUser, "id"> | undefined
        /** Fetch the bot account remotely when READY has not populated `getSelf` */
        fetchSelf?(
            options?: RequestOptions & { readonly signal?: OperationSignal },
        ): BulkAsyncOutcome<Pick<SelfUser, "id">, EUser>
    }
    /** Optional bot member lookup fallback when `users.getSelf` and `options.botUserId` are omitted */
    readonly members?: {
        /** Fetch the bot's own membership in the channel's community */
        fetchSelf?(
            guildId: string,
            options?: RequestOptions & { readonly signal?: OperationSignal },
        ): BulkAsyncOutcome<GuildMember, EMember>
    }
    /** Optional permission calculator used to intersect pre-grant bits with permissions the bot holds in the channel */
    readonly permissions?: {
        /** Fetch the bot's effective permissions in the target channel */
        fetch?(
            target: PermissionTarget,
            options?: RequestOptions & { readonly signal?: OperationSignal },
        ): BulkAsyncOutcome<bigint, EPerm>
    }
}

/**
 * Options for {@link safeDenyChannelPermissions}
 *
 * @category Options
 */
export interface SafeDenyChannelPermissionsOptions extends AuditedRequestOptions {
    /** Whether `targetId` identifies a role (default `"role"`) or a member */
    readonly targetType?: "role" | "member"
    /** Decimal user ID of the bot for pre-granting its own member allow overwrite */
    readonly botUserId?: string
    /**
     * Extra permissions to ensure are allowed on the bot's member overwrite before denying a role target.
     * Always combined with ViewChannel, SendMessages, ManageRoles and `denyBits`
     */
    readonly preserveBits?: PermissionOverwriteBits
    /**
     * Pre-fetched effective permissions of the bot in this channel.
     * When supplied and containing Administrator, pre-granting is skipped unless `forcePreGrant` is true
     */
    readonly botChannelPermissions?: bigint
    /** Whether to pre-grant the bot's member allow overwrite before denying a role target. Defaults to true for role targets */
    readonly preGrantBot?: boolean
    /** Pre-grant the bot member overwrite even when `botChannelPermissions` includes Administrator. Defaults to false */
    readonly forcePreGrant?: boolean
    /** Optional cancellation signal */
    readonly signal?: OperationSignal
}

/**
 * Frozen delta snapshot returned by {@link safeDenyChannelPermissions} and consumed by
 * {@link restoreChannelPermissions} so restoration undoes only the bits added or cleared by the lock
 *
 * @category Roles and permissions
 */
export interface ChannelPermissionSnapshot {
    /** Decimal channel ID where the overwrites were changed */
    readonly channelId: string
    /** Decimal role or member ID whose permissions were denied */
    readonly targetId: string
    /** Whether `targetId` identifies a role or a member */
    readonly targetType: "role" | "member"
    /** Deny bits newly added to the target overwrite */
    readonly addedTargetDeny: bigint
    /** Allow bits cleared from the target overwrite because they overlapped `denyBits` */
    readonly clearedTargetAllow: bigint
    /** Whether the target already had an explicit overwrite prior to `safeDenyChannelPermissions` */
    readonly targetExisted: boolean
    /** Decimal bot user ID whose member allow overwrite was pre-granted, or null when no bot overwrite was written */
    readonly botUserId: string | null
    /** Allow bits newly added to the bot's member overwrite before denying the target */
    readonly addedBotAllow: bigint
    /** Deny bits cleared from the bot's member overwrite when pre-granting */
    readonly clearedBotDeny: bigint
    /** Whether the bot already had an explicit member overwrite prior to `safeDenyChannelPermissions` */
    readonly botOverwriteExisted: boolean
}

/**
 * Options for {@link restoreChannelPermissions}
 *
 * @category Options
 */
export interface RestoreChannelPermissionsOptions extends AuditedRequestOptions {
    /** Optional cancellation signal */
    readonly signal?: OperationSignal
}

/**
 * Action taken on one overwrite during {@link restoreChannelPermissions}
 *
 * @category Roles and permissions
 */
export type OverwriteRestoreAction = "updated" | "removed" | "unchanged"

/**
 * Frozen summary returned by {@link restoreChannelPermissions}
 *
 * @category Roles and permissions
 */
export interface RestoreChannelPermissionsResult {
    /** Action taken on the target overwrite */
    readonly targetAction: OverwriteRestoreAction
    /** Action taken on the bot's member overwrite */
    readonly botAction: OverwriteRestoreAction
}

function isPlainObject(value: unknown): boolean {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

// A queue slot is a release signal only and never rejects. Rate-limit sleeps use the same
// cancellable timer without a slot. Always clean up, including when a custom listener throws.
async function waitForMemberBatch(
    ms: number,
    signal?: OperationSignal,
    slot?: Promise<void>,
): Promise<"acquired" | "timedOut" | "cancelled"> {
    if (signal?.aborted) return "cancelled"
    if (ms <= 0) return "timedOut"
    const { promise, resolve } = Promise.withResolvers<"acquired" | "timedOut" | "cancelled">()
    const onAbort = () => resolve("cancelled")
    const timer = setTimeout(() => resolve("timedOut"), ms)
    try {
        signal?.addEventListener("abort", onAbort, { once: true })
        void slot?.then(() => resolve("acquired"))
        return await promise
    } finally {
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
    }
}

async function defaultSleep(ms: number, signal?: OperationSignal): Promise<void> {
    await waitForMemberBatch(ms, signal)
}

function validateGatewayIds(userIds: readonly string[]): readonly string[] {
    if (!Array.isArray(userIds))
        throw new ConfigurationError("configuration", "The userIds list must be an array of decimal IDs")
    const result: string[] = []
    const seen = new Set<string>()
    for (const rawId of userIds) {
        const id = inputGatewayId(rawId)
        if (id === undefined)
            throw new ConfigurationError("configuration", "Every entry in userIds must be a positive decimal ID")
        if (!seen.has(id)) {
            seen.add(id)
            result.push(id)
        }
    }
    return result
}

type BatchFailure = CancelledError | ClientClosedError | ConfigurationError

function batchFailure(error: unknown): error is BatchFailure {
    return error instanceof CancelledError || error instanceof ClientClosedError || error instanceof ConfigurationError
}

interface GatewayRequest {
    readonly query: { readonly userIds: readonly string[]; readonly presences?: boolean }
    readonly timeoutMs: number
}

// Each execution owns its evidence. Only a member or a confirmed REST absence earns a timestamp,
// so even cancellation of work by the deadline leaves a complete partition of the input IDs.
class MemberBatch {
    readonly members = new Map<string, GuildMember>()
    readonly observedAt = new Map<string, number>()
    readonly missingIds: string[] = []
    readonly fallbackIds: string[] = []
    timedOut = false
    #offset = 0
    #retries = 0
    readonly #deadline: number

    constructor(
        readonly input: ValidatedMembersBatchInput,
        readonly options: FetchMembersBatchOptions,
        readonly now: () => number,
        readonly timestamp: () => number,
    ) {
        this.#deadline = now() + input.budgetMs
    }

    remaining(ceiling = this.input.budgetMs): number {
        const left = this.#deadline - this.now()
        if (left <= 0) this.timedOut = true
        return Math.max(0, Math.min(ceiling, Math.ceil(left)))
    }

    nextRequest(): GatewayRequest | undefined {
        const { dedupedIds } = this.input
        if (this.#offset >= dedupedIds.length) return
        const timeoutMs = this.remaining(this.options.chunkTimeoutMs)
        if (!timeoutMs) return
        const userIds = dedupedIds
            .slice(this.#offset, this.#offset + memberChunkMaxBatchSize)
            .filter((id) => !this.members.has(id))
        const { presences } = this.options
        return { query: { userIds, ...(presences === undefined ? {} : { presences }) }, timeoutMs }
    }

    receive(request: GatewayRequest, chunk: MemberChunk): ConfigurationError | undefined {
        const { validGuildId } = this.input
        if (
            chunk.guildId !== validGuildId ||
            chunk.members.some(
                (member) => member.guildId !== validGuildId || !request.query.userIds.includes(member.userId),
            )
        )
            return new ConfigurationError("configuration", "The member stream returned a different community or user")
        if (!this.remaining()) return
        const observedAt = this.timestamp()
        for (const member of chunk.members) {
            this.members.set(member.userId, member)
            this.observedAt.set(member.userId, observedAt)
        }
    }

    // Only retry unread IDs. A rate-limited request can have been refused before dispatch, so
    // exhausting its retries must not turn it or any later groups into a flood of REST calls.
    finishRequest(request: GatewayRequest, error: unknown): number | undefined {
        const unread = request.query.userIds.filter((id) => !this.members.has(id))
        if (error instanceof MemberChunkError && error.reason === "timeout") this.timedOut = true
        if (unread.length && error instanceof MemberChunkError && error.reason === "rateLimit") {
            const wait = error.retryAfterMs
            const left = this.#deadline - this.now()
            if (left <= 0) this.timedOut = true
            else if (
                wait !== null &&
                Number.isFinite(wait) &&
                wait >= 0 &&
                this.#retries < maxConsecutiveMemberRateLimitRetries
            ) {
                const delay = Math.max(wait, minMemberRateLimitRetryDelayMs)
                if (delay < left) {
                    this.#retries++
                    return delay
                }
                this.timedOut = true
            }
            this.#offset = this.input.dedupedIds.length
            return
        }
        if (this.options.fallbackToRest) this.fallbackIds.push(...unread)
        this.#offset += memberChunkMaxBatchSize
        this.#retries = 0
        if (error !== undefined) this.#offset = this.input.dedupedIds.length
        if (this.now() >= this.#deadline && unread.length) this.timedOut = true
    }

    recordRest(userId: string, member: GuildMember | undefined, error: unknown): BatchFailure | undefined {
        if (batchFailure(error)) return error
        if (errors.reason(error) === "timeout") this.timedOut = true
        if (!this.remaining()) return
        if (member !== undefined) {
            if (member.guildId !== this.input.validGuildId || member.userId !== userId)
                return new ConfigurationError(
                    "configuration",
                    "The member lookup returned a different community or user",
                )
            this.members.set(userId, member)
        } else if (errors.isNotFound(error, "member")) {
            this.missingIds.push(userId)
        } else return
        this.observedAt.set(userId, this.timestamp())
    }

    result(): FetchMembersBatchResult {
        return Object.freeze({
            members: this.members,
            observedAt: this.observedAt,
            missingIds: Object.freeze(this.missingIds),
            unknownIds: Object.freeze(this.input.dedupedIds.filter((id) => !this.observedAt.has(id))),
            timedOut: this.timedOut,
        })
    }
}

interface ValidatedMembersBatchInput {
    readonly validGuildId: string
    readonly dedupedIds: readonly string[]
    readonly budgetMs: number
    readonly getNow: () => number
    readonly sleep: (ms: number, signal?: OperationSignal) => Promise<void>
}

function validateMembersBatchInput(
    guildId: string,
    userIds: readonly string[],
    options: FetchMembersBatchOptions,
): ValidatedMembersBatchInput {
    if (!isPlainObject(options)) throw new ConfigurationError("configuration", "Member batch options must be an object")
    const validGuildId = inputGatewayId(guildId)
    if (validGuildId === undefined)
        throw new ConfigurationError("guildId", "The guildId must be a positive decimal string")
    const dedupedIds = validateGatewayIds(userIds)
    const budgetMs = options.budgetMs ?? defaultMemberBatchBudgetMs
    if (!integerInRange(budgetMs, 1, 2_147_483_647))
        throw new ConfigurationError("timeoutMs", "The budgetMs option must be an integer from 1 through 2,147,483,647")
    if (options.chunkTimeoutMs !== undefined && !integerInRange(options.chunkTimeoutMs, 1, 2_147_483_647))
        throw new ConfigurationError(
            "timeoutMs",
            "The chunkTimeoutMs option must be an integer from 1 through 2,147,483,647",
        )
    if (options.restTimeoutMs !== undefined && !integerInRange(options.restTimeoutMs, 1, 2_147_483_647))
        throw new ConfigurationError(
            "timeoutMs",
            "The restTimeoutMs option must be an integer from 1 through 2,147,483,647",
        )
    if (options.fallbackToRest !== undefined && typeof options.fallbackToRest !== "boolean")
        throw new ConfigurationError("configuration", "The fallbackToRest option must be a boolean")
    if (options.presences !== undefined && typeof options.presences !== "boolean")
        throw new ConfigurationError("configuration", "The presences option must be a boolean")
    const getNow = options.now ?? Date.now
    if (typeof getNow !== "function") throw new ConfigurationError("configuration", "The now option must be a function")
    const sleep = options.sleep ?? defaultSleep
    if (typeof sleep !== "function")
        throw new ConfigurationError("configuration", "The sleep option must be a function")
    return { validGuildId, dedupedIds, budgetMs, getNow, sleep }
}

/**
 * Fetch distinct member IDs in gateway requests of up to 100. The budget starts before waiting for other batches
 * on the same client. A rate limit retries unread IDs up to eight times with at least 50 ms between attempts.
 * Other stream failures stop further gateway requests. Delivered members survive and optional REST reads cover
 * omissions and unread IDs from the failed request, after releasing the gateway queue
 *
 * Invalid inputs and mismatched reply identities return ConfigurationError. Aborting the signal returns
 * CancelledError and client closure returns ClientClosedError. Other read failures leave unresolved IDs unknown
 *
 * @category Guilds and members
 */
export function fetchMembersBatch<EChunk = unknown, EFetch = EChunk>(
    client: MembersBatchClient<EChunk, EFetch>,
    guildId: string,
    userIds: readonly string[],
    options: FetchMembersBatchOptions = {},
): ResultAsync<FetchMembersBatchResult, CancelledError | ClientClosedError | ConfigurationError> {
    let input: ValidatedMembersBatchInput
    try {
        input = validateMembersBatchInput(guildId, userIds, options)
        const invalidSignal = operationSignalError(options.signal)
        if (invalidSignal) return errAsync(invalidSignal)
    } catch (error) {
        if (error instanceof ConfigurationError) return errAsync(error)
        throw error
    }

    return new ResultAsync(
        (async (): Promise<Result<FetchMembersBatchResult, BatchFailure>> => {
            const { signal } = options
            if (signal?.aborted) return err(new CancelledError())
            const { validGuildId, getNow, sleep } = input
            const batch = new MemberBatch(input, options, getNow, getNow)
            if (!input.dedupedIds.length) return ok(batch.result())

            const previous = memberChunkQueues.get(client) ?? Promise.resolve()
            const { promise: gate, resolve: release } = Promise.withResolvers<void>()
            const tail = previous.then(() => gate)
            memberChunkQueues.set(client, tail)
            void tail.finally(() => {
                if (memberChunkQueues.get(client) === tail) memberChunkQueues.delete(client)
            })

            try {
                const slot = await waitForMemberBatch(batch.remaining(), signal, previous)
                if (slot === "cancelled") return err(new CancelledError())
                if (slot === "timedOut") {
                    batch.timedOut = true
                    return ok(batch.result())
                }
                for (let request = batch.nextRequest(); request; request = batch.nextRequest()) {
                    if (signal?.aborted) return err(new CancelledError())
                    let failure: EChunk | undefined
                    for await (const chunk of client.members.iterateChunks(validGuildId, request.query, {
                        timeoutMs: request.timeoutMs,
                        ...(signal === undefined ? {} : { signal }),
                    })) {
                        if (chunk.isErr()) {
                            if (batchFailure(chunk.error)) return err(chunk.error)
                            failure = chunk.error
                            break
                        }
                        const invalid = batch.receive(request, chunk.value)
                        if (invalid) return err(invalid)
                        if (batch.timedOut) break
                    }
                    if (signal?.aborted) return err(new CancelledError())
                    const delay = batch.finishRequest(request, failure)
                    if (delay !== undefined) await sleep(delay, signal)
                }
            } finally {
                release()
            }

            if (batch.fallbackIds.length && client.members.fetch) {
                for (const userId of batch.fallbackIds) {
                    if (signal?.aborted) return err(new CancelledError())
                    const timeoutMs = batch.remaining(options.restTimeoutMs)
                    if (!timeoutMs) break
                    const fetched = await resolveOutcome(
                        client.members.fetch(
                            { guildId: validGuildId, userId },
                            { timeoutMs, ...(signal === undefined ? {} : { signal }) },
                        ),
                    )
                    const failure = fetched.isOk()
                        ? batch.recordRest(userId, fetched.value, undefined)
                        : batch.recordRest(userId, undefined, fetched.error)
                    if (failure) return err(failure)
                }
            }
            return signal?.aborted ? err(new CancelledError()) : ok(batch.result())
        })(),
    )
}

/**
 * Fetch members with the same batching, rate-limit and optional REST rules as {@link fetchMembersBatch}.
 * Each execution starts a fresh budget before queuing on the client and uses the caller's Clock for deadlines,
 * sleeps and observation times. Expiry interrupts pending work and returns evidence collected so far after cleanup.
 * Invalid inputs and mismatched reply identities fail with ConfigurationError. Client closure fails with
 * ClientClosedError. Caller interruption and defects keep their Cause through stream and REST cleanup
 *
 * @category Guilds and members
 */
export function fetchMembersBatchEffect<EChunk = unknown, EFetch = EChunk>(
    client: MembersBatchEffectClient<EChunk, EFetch>,
    guildId: string,
    userIds: readonly string[],
    options: Omit<FetchMembersBatchOptions, "signal" | "now" | "sleep"> = {},
): Effect.Effect<FetchMembersBatchResult, CancelledError | ClientClosedError | ConfigurationError> {
    return Effect.gen(function* () {
        let input: ValidatedMembersBatchInput
        try {
            input = validateMembersBatchInput(guildId, userIds, options)
        } catch (error) {
            if (error instanceof ConfigurationError) return yield* Effect.fail(error)
            throw error
        }
        const clock = yield* Clock.Clock
        const batch = new MemberBatch(
            input,
            options,
            () => nowMs(clock),
            () => clock.currentTimeMillisUnsafe(),
        )
        if (!input.dedupedIds.length) return batch.result()
        let queue = effectMemberChunkQueues.get(client)
        if (!queue) {
            queue = Semaphore.makeUnsafe(1)
            effectMemberChunkQueues.set(client, queue)
        }
        const gateway = queue.withPermit(
            Effect.gen(function* () {
                for (;;) {
                    const current = batch.nextRequest()
                    if (!current) break
                    const stream = client.members.iterateChunks(input.validGuildId, current.query, {
                        timeoutMs: current.timeoutMs,
                    })
                    const outcome = yield* stream.pipe(
                        Stream.runForEach((chunk) => {
                            const invalid = batch.receive(current, chunk)
                            return invalid ? Effect.fail(invalid) : Effect.void
                        }),
                        Effect.result,
                    )
                    const failure = outcome._tag === "Failure" ? outcome.failure : undefined
                    if (batchFailure(failure)) return yield* Effect.fail(failure)
                    const delay = batch.finishRequest(current, failure)
                    if (delay !== undefined) yield* Effect.sleep(delay)
                }
            }),
        )

        const read = Effect.gen(function* () {
            yield* gateway
            if (!batch.fallbackIds.length || !client.members.fetch) return
            for (const userId of batch.fallbackIds) {
                const timeoutMs = batch.remaining(options.restTimeoutMs)
                if (!timeoutMs) break
                const fetched = yield* Effect.result(
                    client.members.fetch({ guildId: input.validGuildId, userId }, { timeoutMs }),
                )
                const failure =
                    fetched._tag === "Success"
                        ? batch.recordRest(userId, fetched.success, undefined)
                        : batch.recordRest(userId, undefined, fetched.failure)
                if (failure) return yield* Effect.fail(failure)
            }
        })
        const outcome = yield* read.pipe(
            withDeadline(batch.remaining(), () => "expired" as const),
            Effect.result,
        )
        if (outcome._tag === "Failure") {
            if (outcome.failure !== "expired") return yield* Effect.fail(outcome.failure)
            batch.timedOut = true
        }
        return batch.result()
    })
}

function validateChannelIds(channelIds: readonly string[]): readonly string[] {
    if (!Array.isArray(channelIds))
        throw new ConfigurationError("channelId", "The channelIds list must be an array of decimal IDs")
    const result: string[] = []
    const seen = new Set<string>()
    for (const rawId of channelIds) {
        const id = inputId(rawId)
        if (id === undefined)
            throw new ConfigurationError("channelId", "Every entry in channelIds must be a valid decimal ID")
        if (!seen.has(id)) {
            seen.add(id)
            result.push(id)
        }
    }
    return result
}

function shouldAbortOnFetchAllError(error: unknown, fallbackToIndividual: boolean): boolean {
    return (
        !fallbackToIndividual ||
        batchFailure(error) ||
        error instanceof SdkDefect ||
        errors.isRateLimited(error) ||
        errors.isNotFound(error, "guild")
    )
}

function recordChannel(
    channels: Map<string, GuildChannel>,
    guildId: string,
    id: string,
    channel: GuildChannel,
): ConfigurationError | undefined {
    // The single-channel route is global, so a successful read alone does not establish community membership.
    if (channel.guildId !== guildId || channel.id !== id)
        return new ConfigurationError(
            "configuration",
            "The channel lookup did not match the requested community and channel",
        )
    channels.set(id, channel)
}

function resolveChannelSnapshot(
    channels: Map<string, GuildChannel>,
    guildId: string,
    ids: readonly string[],
    snapshot: readonly GuildChannel[],
): string[] | ConfigurationError {
    const byId = new Map<string, GuildChannel>()
    for (const channel of snapshot) byId.set(channel.id, channel)
    const unresolved: string[] = []
    for (const id of ids) {
        const hit = byId.get(id)
        if (hit === undefined) unresolved.push(id)
        else {
            const mismatch = recordChannel(channels, guildId, id, hit)
            if (mismatch) return mismatch
        }
    }
    return unresolved
}

/**
 * Fetch a batch of community channels and threads efficiently.
 * Reads `channels.fetchAll(guildId)` once when more than one channel ID is requested, resolves matching channels from
 * the snapshot map, and falls back to bounded-concurrency per-ID `channels.fetch` calls for threads, channels absent
 * from `fetchAll` or when `fetchAll` fails for a reason other than cancellation, client closure, configuration error,
 * rate limit, `SdkDefect` or `UNKNOWN_GUILD` 404 (unless `fallbackToIndividual` is false).
 * A channel that does not match the requested community and channel ID fails the batch with `ConfigurationError`
 *
 * @category Channels
 */
export function fetchChannelsBatch<E = unknown>(
    client: ChannelsBatchClient<E>,
    guildId: string,
    channelIds: readonly string[],
    options: FetchChannelsBatchOptions = {},
): ResultAsync<FetchChannelsBatchResult<E>, E | CancelledError | ClientClosedError | ConfigurationError> {
    let validGuildId: string
    let dedupedIds: readonly string[]
    let concurrency: number
    let fallbackToIndividual: boolean
    try {
        if (!isPlainObject(options))
            throw new ConfigurationError("configuration", "Channel batch options must be an object")
        const resolvedGuildId = inputId(guildId)
        if (resolvedGuildId === undefined)
            throw new ConfigurationError("guildId", "The guildId must be a valid decimal string")
        validGuildId = resolvedGuildId
        dedupedIds = validateChannelIds(channelIds)
        concurrency = options.concurrency ?? defaultChannelFallbackConcurrency
        if (!integerInRange(concurrency, 1, 16))
            throw new ConfigurationError("concurrency", "The concurrency option must be an integer from 1 through 16")
        if (options.fallbackToIndividual !== undefined && typeof options.fallbackToIndividual !== "boolean")
            throw new ConfigurationError("configuration", "The fallbackToIndividual option must be a boolean")
        fallbackToIndividual = options.fallbackToIndividual ?? true
    } catch (error) {
        if (error instanceof ConfigurationError) return errAsync(error)
        throw error
    }
    const reqOptions: RequestOptions & { readonly signal?: OperationSignal } = {
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
    }

    return new ResultAsync(
        (async (): Promise<
            Result<FetchChannelsBatchResult<E>, E | CancelledError | ClientClosedError | ConfigurationError>
        > => {
            if (options.signal?.aborted) return err(new CancelledError())
            const channels = new Map<string, GuildChannel>()
            const missingIds: string[] = []
            const failed = new Map<string, E>()
            if (dedupedIds.length === 0) {
                return ok(Object.freeze({ channels, missingIds: Object.freeze(missingIds), failed }))
            }

            let unresolved: string[]
            if (dedupedIds.length === 1) {
                unresolved = [...dedupedIds]
            } else {
                const allRes = await resolveOutcome(client.channels.fetchAll(validGuildId, reqOptions))
                if (allRes.isErr()) {
                    if (shouldAbortOnFetchAllError(allRes.error, fallbackToIndividual)) return err(allRes.error)
                    if (options.signal?.aborted) return err(new CancelledError())
                    unresolved = [...dedupedIds]
                } else {
                    const pending = resolveChannelSnapshot(channels, validGuildId, dedupedIds, allRes.value)
                    if (pending instanceof ConfigurationError) return err(pending)
                    unresolved = pending
                }
            }

            if (unresolved.length > 0) {
                let cursor = 0
                let abortFailure: BatchFailure | undefined
                const worker = async () => {
                    while (abortFailure === undefined) {
                        const index = cursor++
                        if (index >= unresolved.length) return
                        const id = unresolved[index]!
                        if (options.signal?.aborted) {
                            abortFailure = new CancelledError()
                            return
                        }
                        const res = await resolveOutcome(client.channels.fetch(id, reqOptions))
                        if (res.isOk()) {
                            const mismatch = recordChannel(channels, validGuildId, id, res.value)
                            if (mismatch) {
                                abortFailure = mismatch
                                return
                            }
                        } else if (batchFailure(res.error)) {
                            abortFailure = res.error
                            return
                        } else if (errors.isNotFound(res.error, "channel")) {
                            missingIds.push(id)
                        } else {
                            failed.set(id, res.error)
                        }
                    }
                }
                const laneCount = Math.min(concurrency, unresolved.length)
                await Promise.all(Array.from({ length: laneCount }, () => worker()))
                if (abortFailure !== undefined) return err(abortFailure)
            }

            return ok(Object.freeze({ channels, missingIds: Object.freeze(missingIds), failed }))
        })(),
    )
}

/**
 * Effect-native counterpart of {@link fetchChannelsBatch} for Fluxerly Effect clients.
 * A channel that does not match the requested community and channel ID fails the batch with `ConfigurationError`
 *
 * @category Channels
 */
export function fetchChannelsBatchEffect<E = unknown>(
    client: ChannelsBatchEffectClient<E>,
    guildId: string,
    channelIds: readonly string[],
    options: Omit<FetchChannelsBatchOptions, "signal"> = {},
): Effect.Effect<FetchChannelsBatchResult<E>, E | ConfigurationError> {
    return Effect.gen(function* () {
        if (!isPlainObject(options))
            return yield* Effect.fail(
                new ConfigurationError("configuration", "Channel batch options must be an object"),
            )
        const validGuildId = inputId(guildId)
        if (validGuildId === undefined)
            return yield* Effect.fail(new ConfigurationError("guildId", "The guildId must be a valid decimal string"))
        let dedupedIds: readonly string[]
        try {
            dedupedIds = validateChannelIds(channelIds)
        } catch (error) {
            if (error instanceof ConfigurationError) return yield* Effect.fail(error)
            throw error
        }
        const concurrency = options.concurrency ?? defaultChannelFallbackConcurrency
        if (!integerInRange(concurrency, 1, 16))
            return yield* Effect.fail(
                new ConfigurationError("concurrency", "The concurrency option must be an integer from 1 through 16"),
            )
        if (options.fallbackToIndividual !== undefined && typeof options.fallbackToIndividual !== "boolean")
            return yield* Effect.fail(
                new ConfigurationError("configuration", "The fallbackToIndividual option must be a boolean"),
            )
        const fallbackToIndividual = options.fallbackToIndividual ?? true
        const reqOptions: RequestOptions = options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }

        const channels = new Map<string, GuildChannel>()
        const missingIds: string[] = []
        const failed = new Map<string, E>()
        if (dedupedIds.length === 0) return Object.freeze({ channels, missingIds: Object.freeze(missingIds), failed })

        let unresolved: string[]
        if (dedupedIds.length === 1) {
            unresolved = [...dedupedIds]
        } else {
            const allOutcome = yield* Effect.result(client.channels.fetchAll(validGuildId, reqOptions))
            if (allOutcome._tag === "Failure") {
                if (shouldAbortOnFetchAllError(allOutcome.failure, fallbackToIndividual))
                    return yield* Effect.fail(allOutcome.failure)
                unresolved = [...dedupedIds]
            } else {
                const pending = resolveChannelSnapshot(channels, validGuildId, dedupedIds, allOutcome.success)
                if (pending instanceof ConfigurationError) return yield* Effect.fail(pending)
                unresolved = pending
            }
        }

        if (unresolved.length > 0) {
            yield* Effect.forEach(
                unresolved,
                (id) =>
                    Effect.gen(function* () {
                        const outcome = yield* Effect.result(client.channels.fetch(id, reqOptions))
                        if (outcome._tag === "Success") {
                            const mismatch = recordChannel(channels, validGuildId, id, outcome.success)
                            if (mismatch) return yield* Effect.fail(mismatch)
                        } else if (batchFailure(outcome.failure)) {
                            return yield* Effect.fail(outcome.failure)
                        } else if (errors.isNotFound(outcome.failure, "channel")) {
                            missingIds.push(id)
                        } else {
                            failed.set(id, outcome.failure)
                        }
                    }),
                { concurrency },
            )
        }

        return Object.freeze({ channels, missingIds: Object.freeze(missingIds), failed })
    })
}

function resolveWritableBits(value: PermissionOverwriteBits, label: string): bigint {
    let bits: bigint
    if (typeof value === "bigint") {
        bits = value
    } else {
        try {
            bits = permissionBits.from(value)
        } catch (error) {
            if (error instanceof HelperError) {
                throw new ConfigurationError(
                    "configuration",
                    `${label} must be valid Fluxer permission names or bitfield values`,
                    { cause: error },
                )
            }
            throw error
        }
    }
    if (bits < 0n || bits > maxWritableOverwriteBits)
        throw new ConfigurationError(
            "configuration",
            `${label} must be within Fluxer's writable overwrite range 0n through 9_223_372_036_854_775_807n`,
        )
    return bits
}

async function resolveBotUserId<EChannel, EMember, EUser, EPerm>(
    client: SafeOverwriteClient<EChannel, EMember, EUser, EPerm>,
    guildId: string,
    explicitBotUserId: string | undefined,
    reqOptions: RequestOptions & { readonly signal?: OperationSignal },
): Promise<Result<string | undefined, EMember | EUser>> {
    if (explicitBotUserId !== undefined) return ok(explicitBotUserId)
    const cachedSelf = client.users?.getSelf?.()?.id
    if (cachedSelf !== undefined) return ok(cachedSelf)
    if (client.members?.fetchSelf !== undefined) {
        const selfMember = await resolveOutcome(client.members.fetchSelf(guildId, reqOptions))
        if (selfMember.isErr()) return err(selfMember.error)
        return ok(selfMember.value.userId)
    }
    if (client.users?.fetchSelf !== undefined) {
        const selfUser = await resolveOutcome(client.users.fetchSelf(reqOptions))
        if (selfUser.isErr()) return err(selfUser.error)
        return ok(selfUser.value.id)
    }
    return ok(undefined)
}

interface PreGrantOutcome {
    readonly botUserId: string | null
    readonly addedBotAllow: bigint
    readonly clearedBotDeny: bigint
    readonly botOverwriteExisted: boolean
    readonly writtenOverwrite: PermissionOverwrite | null
}

async function applyBotPreGrant<EChannel, EMember, EUser, EPerm>(input: {
    readonly client: SafeOverwriteClient<EChannel, EMember, EUser, EPerm>
    readonly channel: GuildChannel
    readonly overwrites: readonly PermissionOverwrite[]
    readonly denyMask: bigint
    readonly extraPreserve: bigint
    readonly options: SafeDenyChannelPermissionsOptions
    readonly readOptions: RequestOptions & { readonly signal?: OperationSignal }
    readonly writeOptions: AuditedRequestOptions & { readonly signal?: OperationSignal }
}): Promise<Result<PreGrantOutcome, EChannel | EMember | EUser | EPerm | CancelledError>> {
    const { client, channel, overwrites, denyMask, extraPreserve, options, readOptions, writeOptions } = input
    const empty: PreGrantOutcome = {
        botUserId: null,
        addedBotAllow: 0n,
        clearedBotDeny: 0n,
        botOverwriteExisted: false,
        writtenOverwrite: null,
    }
    const botIdRes = await resolveBotUserId(client, channel.guildId, options.botUserId, readOptions)
    if (botIdRes.isErr()) return err(botIdRes.error)
    const botUserId = botIdRes.value
    if (botUserId === undefined) return ok(empty)

    let heldBits = options.botChannelPermissions
    if (heldBits === undefined && client.permissions?.fetch !== undefined) {
        const permRes = await resolveOutcome(
            client.permissions.fetch(
                { guildId: channel.guildId, userId: botUserId, channelId: channel.id },
                readOptions,
            ),
        )
        if (permRes.isErr()) return err(permRes.error)
        heldBits = permRes.value
    }
    const isAdmin = heldBits !== undefined && (heldBits & Permissions.Administrator) === Permissions.Administrator
    if (isAdmin && options.forcePreGrant !== true) return ok(empty)

    const desiredBotAllow = (defaultRestorableBotBits | denyMask | extraPreserve) & maxWritableOverwriteBits
    const safeBotAllow =
        heldBits === undefined ? desiredBotAllow : desiredBotAllow & heldBits & maxWritableOverwriteBits
    const priorBot = overwrites.find((o) => o.type === "member" && o.id === botUserId)
    const priorAllow = priorBot?.allow ?? 0n
    const priorDeny = priorBot?.deny ?? 0n
    const addedBotAllow = safeBotAllow & ~priorAllow
    const clearedBotDeny = safeBotAllow & priorDeny
    if (addedBotAllow === 0n && clearedBotDeny === 0n) {
        return ok({
            botUserId: null,
            addedBotAllow: 0n,
            clearedBotDeny: 0n,
            botOverwriteExisted: priorBot !== undefined,
            writtenOverwrite: null,
        })
    }
    if (options.signal?.aborted) return err(new CancelledError())
    const writtenOverwrite: PermissionOverwrite = {
        id: botUserId,
        type: "member",
        allow: (priorAllow | safeBotAllow) & maxWritableOverwriteBits,
        deny: priorDeny & ~safeBotAllow & maxWritableOverwriteBits,
    }
    const botWriteRes = await resolveOutcome(
        client.channels.setPermissionOverwrite(channel.id, writtenOverwrite, writeOptions),
    )
    if (botWriteRes.isErr()) return err(botWriteRes.error)
    return ok({
        botUserId,
        addedBotAllow,
        clearedBotDeny,
        botOverwriteExisted: priorBot !== undefined,
        writtenOverwrite,
    })
}

async function applySingleOverwriteRestore<EChannel, EMember, EUser, EPerm>(input: {
    readonly client: SafeOverwriteClient<EChannel, EMember, EUser, EPerm>
    readonly channelId: string
    readonly overwrites: readonly PermissionOverwrite[]
    readonly id: string
    readonly type: "role" | "member"
    readonly restoreAllow: bigint
    readonly clearAllow: bigint
    readonly restoreDeny: bigint
    readonly clearDeny: bigint
    readonly writeOptions: AuditedRequestOptions & { readonly signal?: OperationSignal }
}): Promise<Result<OverwriteRestoreAction, EChannel | CancelledError>> {
    const { client, channelId, overwrites, id, type, restoreAllow, clearAllow, restoreDeny, clearDeny, writeOptions } =
        input
    const current = overwrites.find((o) => o.type === type && o.id === id)
    const nextAllow = ((current?.allow ?? 0n) | restoreAllow) & ~clearAllow & maxWritableOverwriteBits
    const nextDeny = ((current?.deny ?? 0n) | restoreDeny) & ~clearDeny & maxWritableOverwriteBits
    if (permissionBits.isEmptyOverwrite({ allow: nextAllow, deny: nextDeny })) {
        if (current === undefined) return ok("unchanged")
        if (writeOptions.signal?.aborted) return err(new CancelledError())
        const removeRes = await resolveOutcome(client.channels.removePermissionOverwrite(channelId, id, writeOptions))
        return removeRes.isErr() ? err(removeRes.error) : ok("removed")
    }
    if (current !== undefined && current.allow === nextAllow && current.deny === nextDeny) return ok("unchanged")
    if (writeOptions.signal?.aborted) return err(new CancelledError())
    const setRes = await resolveOutcome(
        client.channels.setPermissionOverwrite(channelId, { id, type, allow: nextAllow, deny: nextDeny }, writeOptions),
    )
    return setRes.isErr() ? err(setRes.error) : ok("updated")
}

interface ValidatedSafeDenyInput {
    readonly validChannelId: string
    readonly validTargetId: string
    readonly targetType: "role" | "member"
    readonly denyMask: bigint
    readonly extraPreserve: bigint
    readonly preGrantBot: boolean
}

function validateSafeDenyInput(
    channelId: string,
    targetId: string,
    denyBits: PermissionOverwriteBits,
    options: SafeDenyChannelPermissionsOptions,
): ValidatedSafeDenyInput {
    if (!isPlainObject(options))
        throw new ConfigurationError("configuration", "Channel permission deny options must be an object")
    const validChannelId = inputId(channelId)
    if (validChannelId === undefined)
        throw new ConfigurationError("channelId", "The channelId must be a valid decimal string")
    const validTargetId = inputId(targetId)
    if (validTargetId === undefined)
        throw new ConfigurationError("configuration", "The targetId must be a valid decimal string")
    const targetType = options.targetType ?? "role"
    if (targetType !== "role" && targetType !== "member")
        throw new ConfigurationError("configuration", 'The targetType option must be "role" or "member"')
    if (options.botUserId !== undefined && inputId(options.botUserId) === undefined)
        throw new ConfigurationError("configuration", "The botUserId option must be a valid decimal string")

    const denyMask = resolveWritableBits(denyBits, "The denyBits mask")
    const extraPreserve =
        options.preserveBits === undefined ? 0n : resolveWritableBits(options.preserveBits, "The preserveBits mask")
    const preGrantBot = options.preGrantBot ?? targetType === "role"
    return { validChannelId, validTargetId, targetType, denyMask, extraPreserve, preGrantBot }
}

/**
 * Safely deny permissions on a channel role or member target while protecting a non-Administrator bot from Fluxer's
 * `@everyone`-deny self-lockout trap.
 * Pre-grants a bot member allow overwrite for restorable posting and management bits BEFORE denying the target, and
 * returns a frozen {@link ChannelPermissionSnapshot} for lossless restoration via {@link restoreChannelPermissions}
 *
 * @category Roles and permissions
 */
/* oxlint-disable max-params -- preserves the five-argument public signature with optional trailing options */
export function safeDenyChannelPermissions<EChannel = unknown, EMember = EChannel, EUser = EChannel, EPerm = EChannel>(
    client: SafeOverwriteClient<EChannel, EMember, EUser, EPerm>,
    channelId: string,
    targetId: string,
    denyBits: PermissionOverwriteBits,
    options: SafeDenyChannelPermissionsOptions = {},
): ResultAsync<ChannelPermissionSnapshot, EChannel | EMember | EUser | EPerm | CancelledError | ConfigurationError> {
    /* oxlint-enable max-params */
    let validated: ValidatedSafeDenyInput
    try {
        validated = validateSafeDenyInput(channelId, targetId, denyBits, options)
    } catch (error) {
        if (error instanceof ConfigurationError) return errAsync(error)
        throw error
    }
    const { validChannelId, validTargetId, targetType, denyMask, extraPreserve, preGrantBot } = validated

    const readOptions: RequestOptions & { readonly signal?: OperationSignal } = {
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
    }
    const writeOptions: AuditedRequestOptions & { readonly signal?: OperationSignal } = {
        ...readOptions,
        ...(options.auditReason === undefined ? {} : { auditReason: options.auditReason }),
    }

    return new ResultAsync(
        (async (): Promise<
            Result<ChannelPermissionSnapshot, EChannel | EMember | EUser | EPerm | CancelledError | ConfigurationError>
        > => {
            if (options.signal?.aborted) return err(new CancelledError())
            const channelRes = await resolveOutcome(client.channels.fetch(validChannelId, readOptions))
            if (channelRes.isErr()) return err(channelRes.error)
            const channel = channelRes.value
            const overwrites = channel.permissionOverwrites ?? []

            let preGrant: PreGrantOutcome = {
                botUserId: null,
                addedBotAllow: 0n,
                clearedBotDeny: 0n,
                botOverwriteExisted: false,
                writtenOverwrite: null,
            }
            if (preGrantBot) {
                const preGrantRes = await applyBotPreGrant({
                    client,
                    channel,
                    overwrites,
                    denyMask,
                    extraPreserve,
                    options,
                    readOptions,
                    writeOptions,
                })
                if (preGrantRes.isErr()) return err(preGrantRes.error)
                preGrant = preGrantRes.value
            }

            const rollbackBotPreGrant = async () => {
                if (
                    preGrant.botUserId === null ||
                    preGrant.writtenOverwrite === null ||
                    (preGrant.addedBotAllow === 0n && preGrant.clearedBotDeny === 0n)
                )
                    return
                const rollbackWriteOptions: AuditedRequestOptions = {
                    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
                    ...(options.auditReason === undefined ? {} : { auditReason: options.auditReason }),
                }
                try {
                    await applySingleOverwriteRestore({
                        client,
                        channelId: validChannelId,
                        overwrites: [preGrant.writtenOverwrite],
                        id: preGrant.botUserId,
                        type: "member",
                        restoreAllow: 0n,
                        clearAllow: preGrant.addedBotAllow,
                        restoreDeny: preGrant.clearedBotDeny,
                        clearDeny: 0n,
                        writeOptions: rollbackWriteOptions,
                    })
                } catch {
                    // allow-silent: Best-effort bot overwrite rollback never hides the target overwrite failure
                }
            }

            const priorTarget = overwrites.find((o) => o.type === targetType && o.id === validTargetId)
            const priorTargetAllow = priorTarget?.allow ?? 0n
            const priorTargetDeny = priorTarget?.deny ?? 0n
            const addedTargetDeny = denyMask & ~priorTargetDeny
            const clearedTargetAllow = denyMask & priorTargetAllow

            if (addedTargetDeny !== 0n || clearedTargetAllow !== 0n) {
                if (options.signal?.aborted) {
                    await rollbackBotPreGrant()
                    return err(new CancelledError())
                }
                const targetWriteRes = await resolveOutcome(
                    client.channels.setPermissionOverwrite(
                        validChannelId,
                        {
                            id: validTargetId,
                            type: targetType,
                            allow: priorTargetAllow & ~denyMask & maxWritableOverwriteBits,
                            deny: (priorTargetDeny | denyMask) & maxWritableOverwriteBits,
                        },
                        writeOptions,
                    ),
                )
                if (targetWriteRes.isErr()) {
                    const outcome = errors.outcome(targetWriteRes.error)
                    if (outcome !== undefined && outcome !== "unknown") {
                        await rollbackBotPreGrant()
                    }
                    return err(targetWriteRes.error)
                }
            }

            return ok(
                Object.freeze({
                    channelId: validChannelId,
                    targetId: validTargetId,
                    targetType,
                    addedTargetDeny,
                    clearedTargetAllow,
                    targetExisted: priorTarget !== undefined,
                    botUserId: preGrant.botUserId,
                    addedBotAllow: preGrant.addedBotAllow,
                    clearedBotDeny: preGrant.clearedBotDeny,
                    botOverwriteExisted: preGrant.botOverwriteExisted,
                }),
            )
        })(),
    )
}

function isWritableSnapshotBits(value: unknown): value is bigint {
    return typeof value === "bigint" && value >= 0n && value <= maxWritableOverwriteBits
}

interface ValidatedRestoreSnapshot {
    readonly channelId: string
    readonly targetId: string
    readonly targetType: "role" | "member"
    readonly botUserId: string | null
    readonly addedTargetDeny: bigint
    readonly clearedTargetAllow: bigint
    readonly addedBotAllow: bigint
    readonly clearedBotDeny: bigint
}

function validateRestoreInput(
    channelId: string,
    snapshot: ChannelPermissionSnapshot,
    options: RestoreChannelPermissionsOptions,
): Result<ValidatedRestoreSnapshot, ConfigurationError> {
    if (!isPlainObject(options))
        return err(new ConfigurationError("configuration", "Channel permission restore options must be an object"))
    const validChannelId = inputId(channelId)
    if (validChannelId === undefined)
        return err(new ConfigurationError("channelId", "The channelId must be a valid decimal string"))
    if (!isPlainObject(snapshot) || inputId(snapshot.channelId) !== validChannelId)
        return err(new ConfigurationError("channelId", "The permission snapshot channelId must match channelId"))
    const validTargetId = inputId(snapshot.targetId)
    if (validTargetId === undefined)
        return err(
            new ConfigurationError("configuration", "The permission snapshot targetId must be a valid decimal string"),
        )
    if (snapshot.targetType !== "role" && snapshot.targetType !== "member")
        return err(
            new ConfigurationError("configuration", 'The permission snapshot targetType must be "role" or "member"'),
        )
    const validBotUserId = snapshot.botUserId === null ? null : inputId(snapshot.botUserId)
    if (snapshot.botUserId !== null && validBotUserId === undefined)
        return err(
            new ConfigurationError(
                "configuration",
                "The permission snapshot botUserId must be null or a valid decimal string",
            ),
        )
    if (
        !isWritableSnapshotBits(snapshot.addedTargetDeny) ||
        !isWritableSnapshotBits(snapshot.clearedTargetAllow) ||
        !isWritableSnapshotBits(snapshot.addedBotAllow) ||
        !isWritableSnapshotBits(snapshot.clearedBotDeny)
    )
        return err(
            new ConfigurationError(
                "configuration",
                "The permission snapshot bitfield values must be writable non-negative bigints",
            ),
        )
    return ok({
        channelId: validChannelId,
        targetId: validTargetId,
        targetType: snapshot.targetType,
        botUserId: validBotUserId ?? null,
        addedTargetDeny: snapshot.addedTargetDeny,
        clearedTargetAllow: snapshot.clearedTargetAllow,
        addedBotAllow: snapshot.addedBotAllow,
        clearedBotDeny: snapshot.clearedBotDeny,
    })
}

/**
 * Restore channel permission overwrites from a {@link ChannelPermissionSnapshot} produced by
 * {@link safeDenyChannelPermissions}.
 * Reverses only the bits added or cleared by the lock against the channel's live overwrites, restores the target
 * overwrite before removing the bot's safety allow overwrite, and deletes empty 0n/0n overwrites cleanly
 *
 * @category Roles and permissions
 */
export function restoreChannelPermissions<EChannel = unknown, EMember = EChannel, EUser = EChannel, EPerm = EChannel>(
    client: SafeOverwriteClient<EChannel, EMember, EUser, EPerm>,
    channelId: string,
    snapshot: ChannelPermissionSnapshot,
    options: RestoreChannelPermissionsOptions = {},
): ResultAsync<RestoreChannelPermissionsResult, EChannel | CancelledError | ConfigurationError> {
    const validated = validateRestoreInput(channelId, snapshot, options)
    if (validated.isErr()) return errAsync(validated.error)
    const valid = validated.value

    const readOptions: RequestOptions & { readonly signal?: OperationSignal } = {
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
    }
    const writeOptions: AuditedRequestOptions & { readonly signal?: OperationSignal } = {
        ...readOptions,
        ...(options.auditReason === undefined ? {} : { auditReason: options.auditReason }),
    }

    return new ResultAsync(
        (async (): Promise<Result<RestoreChannelPermissionsResult, EChannel | CancelledError | ConfigurationError>> => {
            if (options.signal?.aborted) return err(new CancelledError())
            const channelRes = await resolveOutcome(client.channels.fetch(valid.channelId, readOptions))
            if (channelRes.isErr()) return err(channelRes.error)
            const overwrites = channelRes.value.permissionOverwrites ?? []

            let targetAction: OverwriteRestoreAction = "unchanged"
            if (valid.addedTargetDeny !== 0n || valid.clearedTargetAllow !== 0n) {
                const targetRes = await applySingleOverwriteRestore({
                    client,
                    channelId: valid.channelId,
                    overwrites,
                    id: valid.targetId,
                    type: valid.targetType,
                    restoreAllow: valid.clearedTargetAllow,
                    clearAllow: 0n,
                    restoreDeny: 0n,
                    clearDeny: valid.addedTargetDeny,
                    writeOptions,
                })
                if (targetRes.isErr()) return err(targetRes.error)
                targetAction = targetRes.value
            }

            let botAction: OverwriteRestoreAction = "unchanged"
            if (valid.botUserId !== null && (valid.addedBotAllow !== 0n || valid.clearedBotDeny !== 0n)) {
                const botRes = await applySingleOverwriteRestore({
                    client,
                    channelId: valid.channelId,
                    overwrites,
                    id: valid.botUserId,
                    type: "member",
                    restoreAllow: 0n,
                    clearAllow: valid.addedBotAllow,
                    restoreDeny: valid.clearedBotDeny,
                    clearDeny: 0n,
                    writeOptions,
                })
                if (botRes.isErr()) return err(botRes.error)
                botAction = botRes.value
            }

            return ok(Object.freeze({ targetAction, botAction }))
        })(),
    )
}
