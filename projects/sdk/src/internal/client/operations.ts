/**
 * Validated client operations: User operations with cache guards, cached resource lookups, direct messages, own-message
 * deletion, typing indicator refresh, voice state updates and application gateway command submission.
 * Invariant: Caller input is read under defect boundaries, cache lookups reject invalid IDs before reading any store,
 * typing refresh fibers stop cleanly on task exit or client closure, and gateway commands validate limits before queueing.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type { MessageBuilder } from "#sdk/builders"
import { ChannelOperationError, type GuildChannel } from "#sdk/channels"
import type { RequestOptions } from "#sdk/client"
import { ClientClosedError } from "#sdk/errors"
import { GatewaySendError, type GatewaySendFailure } from "#sdk/gateway"
import { GuildOperationError, type GuildOperation, type MemberReference, type RoleReference } from "#sdk/guilds"
import { InputValidationFailure, inputValidationFailure, unsupportedKeyFailure } from "#sdk/input-validation"
import { MessageError, MessageOperationError, type MessageOperationFailure, type SendError } from "#sdk/message-errors"
import type { MessageCore, MessageInput, MessageReference } from "#sdk/messages"
import { PresenceError, type PresenceFailure, type PresenceInput } from "#sdk/presence"
import { UserOperationError, type DirectMessageChannel, type User, type UserOperation } from "#sdk/users"
import { VoiceError, type VoiceFailure, type VoiceOperation } from "#sdk/voice"
import type { MessageCache } from "../cache.js"
import type { ChannelCache } from "../channel-cache.js"
import { maximumTimerMs } from "../clock.js"
import { inputId, record } from "../decode/primitives.js"
import { validateVoiceDisconnectAll, validateVoiceOptions, type GatewayVoiceStateUpdate } from "../decode/voice.js"
import { readCaller, suspendInput, suspendMarked } from "../defects.js"
import { mapFailureCause } from "../effect-failures.js"
import { isSubmitFailure, type SubmitFailure } from "../gateway/commands.js"
import type { GuildCache, ResourceKind, Resources } from "../guild-cache.js"
import { ownDeletionOptions } from "../guild-lifecycle.js"
import type { ClientLogger } from "../logging.js"
import type { LogicalScheduler } from "../logical-scheduler.js"
import type { MemberChunkOwner } from "../member-chunks.js"
import { snapshotReference } from "../message.js"
import type { PresenceOwner } from "../presence.js"
import { maxClientPayloadBytes, Opcode, reservedClientOpcodes } from "../protocol/gateway.js"
import type { RestOwner } from "../rest.js"
import { closedBeforeSend } from "../rest/closed.js"
import { guildShardId } from "../sharding.js"
import type { UserCache, UserResources } from "../user-cache.js"
import { directMessageFetch, type UserRequest } from "../users.js"
import type { ClientState } from "./state.js"

const typingRefreshMs = 8_000

/** What validated client operations need from their owning client */
export interface ClientOperationHost<M extends MessageCore> {
    readonly state: ClientState<M>
    readonly logical: LogicalScheduler
    readonly logging: ClientLogger
    readonly rest: RestOwner<M>
    readonly cache: MessageCache<M> | undefined
    readonly resources: GuildCache | undefined
    readonly channelCache: ChannelCache | undefined
    readonly userCache: UserCache
    readonly memberChunks: MemberChunkOwner
    readonly presence: PresenceOwner
    readonly typingClosed: Deferred.Deferred<void>
    readonly typing: Map<symbol, Fiber.Fiber<never, MessageOperationFailure>>
}

export function setPresenceOperation<M extends MessageCore>(host: ClientOperationHost<M>, input: PresenceInput) {
    // The presence owner marks its reads of the caller input, so its own faults stay SDK faults
    return suspendMarked((): Effect.Effect<void, PresenceFailure> => {
        if (host.state.closingOrClosed()) return Effect.fail(new ClientClosedError())
        const failure = host.presence.set(input)
        if (failure === undefined) return Effect.void
        if (failure === false) return Effect.fail(new ClientClosedError())
        return Effect.fail(new PresenceError({ reason: "input", inputValidation: failure.detail }))
    })
}

export function setPresenceMembersOperation<M extends MessageCore>(
    host: ClientOperationHost<M>,
    guildId: string,
    memberIds: readonly string[],
) {
    return suspendMarked((): Effect.Effect<void, PresenceFailure> => {
        if (host.state.closingOrClosed()) return Effect.fail(new ClientClosedError())
        const failure = host.presence.setMembers(guildId, memberIds)
        if (failure === undefined) return Effect.void
        if (failure === "limit") return Effect.fail(new PresenceError({ reason: "limit" }))
        if (failure === false) return Effect.fail(new ClientClosedError())
        return Effect.fail(new PresenceError({ reason: "input", inputValidation: failure.detail }))
    })
}

export function executeUserOperation<M extends MessageCore, A>(
    host: ClientOperationHost<M>,
    operation: UserOperation,
    build: () => UserRequest<A> | InputValidationFailure,
    options?: RequestOptions,
) {
    return suspendInput(() => {
        const configuration = host.state.activeConfiguration()
        if (!configuration) return Effect.fail(closedBeforeSend())
        const request = build()
        if (request instanceof InputValidationFailure)
            return Effect.fail(
                new UserOperationError({
                    operation,
                    reason: "input",
                    outcome: "notDispatched",
                    inputValidation: request.detail,
                }),
            )
        const token = configuration.token
        // Read the caller's options here, where a throwing getter is reported as an application fault
        const timeout = options?.timeoutMs ?? host.rest.defaultTimeoutMs
        const unsupportedOption = record(options)
            ? unsupportedKeyFailure(
                  options,
                  request.optionKeys ?? ["timeoutMs", "signal"],
                  "options",
                  "the operation options",
              )
            : undefined
        return Effect.gen(function* () {
            if (options !== undefined && !record(options))
                return yield* Effect.fail(
                    new UserOperationError({
                        operation,
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: inputValidationFailure(
                            "options",
                            "type",
                            "Operation options must be an object",
                        ).detail,
                    }),
                )
            if (unsupportedOption)
                return yield* Effect.fail(
                    new UserOperationError({
                        operation,
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: unsupportedOption.detail,
                    }),
                )
            if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > maximumTimerMs)
                return yield* Effect.fail(
                    new UserOperationError({
                        operation,
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: inputValidationFailure(
                            "options.timeoutMs",
                            "range",
                            "Operation timeoutMs must be an integer from 1 through 2,147,483,647 milliseconds",
                        ).detail,
                    }),
                )
            const deadline = host.logical.now() + timeout
            if (request.verifyType) {
                const channel = yield* host.rest.user(token, operation, () => directMessageFetch(request.id!), {
                    timeoutMs: timeout,
                })
                if (request.verifyType === "group" && channel.type !== "group")
                    return yield* Effect.fail(
                        new UserOperationError({
                            operation,
                            reason: "input",
                            outcome: "notDispatched",
                            inputValidation: inputValidationFailure(
                                "channelId",
                                "relationship",
                                "This operation requires a group DM channel",
                            ).detail,
                        }),
                    )
            }
            const remaining = Math.floor(deadline - host.logical.now())
            if (remaining <= 0)
                return yield* Effect.fail(
                    new UserOperationError({ operation, reason: "timeout", outcome: "notDispatched" }),
                )
            if (request.noCache) return yield* host.rest.user(token, operation, () => request, { timeoutMs: remaining })
            const guard = host.userCache.begin(request.resource, {
                ...(request.id === undefined ? {} : { id: request.id }),
                mutation: request.method !== "GET",
                ...(request.opensConversation === undefined ? {} : { opensConversation: request.opensConversation }),
                ...(request.replace === undefined ? {} : { replace: request.replace }),
            })
            return yield* host.rest
                .user(token, operation, () => request, { timeoutMs: remaining }, guard)
                .pipe(
                    Effect.tap((value) =>
                        Effect.sync(() => {
                            const cached =
                                request.cacheProject !== undefined
                                    ? [request.cacheProject(value)]
                                    : value === undefined
                                      ? []
                                      : Array.isArray(value)
                                        ? value
                                        : [value]
                            host.userCache.complete(guard, cached as readonly (User | DirectMessageChannel)[])
                            if (request.clearMessages && request.id) host.cache?.deleteChannel(request.id)
                        }),
                    ),
                    Effect.onExit((exit) =>
                        Effect.sync(() => {
                            if (exit._tag === "Failure") {
                                const failed = exit.cause.reasons.find((reason) => reason._tag === "Fail")
                                const userError =
                                    failed?._tag === "Fail" && failed.error instanceof UserOperationError
                                        ? failed.error
                                        : undefined
                                if (!guard.notFoundHandled && userError?.reason === "notFound") {
                                    host.userCache.missing(guard)
                                }
                                const rejected = userError?.outcome === "rejected"
                                const unchanged =
                                    rejected ||
                                    (userError !== undefined &&
                                        (userError.reason === "busy" ||
                                            userError.reason === "rateLimit" ||
                                            userError.reason === "input" ||
                                            (userError.reason === "timeout" && userError.outcome === "notDispatched")))
                                host.userCache.failed(guard, { rejected, unchanged })
                            }
                            if (request.method === "DELETE" && request.id) host.cache?.deleteChannel(request.id)
                        }),
                    ),
                )
        })
    })
}

export function getCachedUserResource<M extends MessageCore, K extends "users" | "directMessages">(
    host: ClientOperationHost<M>,
    kind: K,
    rawId: string,
) {
    return Effect.suspend((): Effect.Effect<UserResources[K] | undefined, ClientClosedError | UserOperationError> => {
        if (host.state.closingOrClosed()) return Effect.fail(new ClientClosedError())
        const id = inputId(rawId)
        if (id === undefined)
            return Effect.fail(
                new UserOperationError({
                    operation: `${kind}.get`,
                    reason: "input",
                    outcome: "notDispatched",
                    inputValidation: inputValidationFailure(
                        kind === "users" ? "userId" : "channelId",
                        "format",
                        kind === "users"
                            ? "User IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly"
                            : "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
                    ).detail,
                }),
            )
        return Effect.succeed(host.userCache.get(kind, id))
    })
}

export function getCachedChannel<M extends MessageCore>(host: ClientOperationHost<M>, rawId: string) {
    return Effect.suspend((): Effect.Effect<GuildChannel | undefined, ClientClosedError | ChannelOperationError> => {
        if (host.state.closingOrClosed()) return Effect.fail(new ClientClosedError())
        const id = inputId(rawId)
        if (id === undefined)
            return Effect.fail(
                new ChannelOperationError({
                    operation: "channels.get",
                    reason: "input",
                    outcome: "notDispatched",
                    inputValidation: inputValidationFailure(
                        "channelId",
                        "format",
                        "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
                    ).detail,
                }),
            )
        return Effect.succeed(host.channelCache?.get(id))
    })
}

export function getCachedGuildResource<M extends MessageCore, K extends ResourceKind>(
    host: ClientOperationHost<M>,
    kind: K,
    target: string | MemberReference | RoleReference,
) {
    return suspendInput((): Effect.Effect<Resources[K] | undefined, ClientClosedError | GuildOperationError> => {
        if (host.state.closingOrClosed()) return Effect.fail(new ClientClosedError())
        const guildId = inputId(kind === "guilds" ? target : record(target) ? target.guildId : undefined)
        const id =
            kind === "guilds"
                ? guildId
                : record(target)
                  ? inputId(kind === "members" ? target.userId : target.id)
                  : undefined
        if (guildId === undefined || id === undefined)
            return Effect.fail(
                new GuildOperationError({
                    operation: `${kind}.get`,
                    reason: "input",
                    outcome: "notDispatched",
                    inputValidation: inputValidationFailure(
                        kind === "guilds" ? "guildId" : "target",
                        "format",
                        kind === "guilds"
                            ? "Guild IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly"
                            : "Resource targets require decimal guild and resource IDs",
                    ).detail,
                }),
            )
        return Effect.sync(() => host.resources?.get(kind, guildId, id))
    })
}

export function guildCacheLookup<M extends MessageCore, A>(
    host: ClientOperationHost<M>,
    operation: GuildOperation,
    rawGuildId: string,
    read: (guildId: string) => A | undefined,
) {
    return suspendInput((): Effect.Effect<A | undefined, ClientClosedError | GuildOperationError> => {
        if (host.state.closingOrClosed()) return Effect.fail(new ClientClosedError())
        const guildId = inputId(rawGuildId)
        if (guildId === undefined)
            return Effect.fail(
                new GuildOperationError({
                    operation,
                    reason: "input",
                    outcome: "notDispatched",
                    inputValidation: inputValidationFailure(
                        "guildId",
                        "format",
                        "Guild IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
                    ).detail,
                }),
            )
        return Effect.sync(() => read(guildId))
    })
}

export function sendDirectMessageOperation<M extends MessageCore>(
    host: ClientOperationHost<M>,
    rawUserId: string,
    input: MessageInput | MessageBuilder<true> | string,
    options?: RequestOptions,
) {
    return suspendInput((): Effect.Effect<M, SendError> => {
        const configuration = host.state.activeConfiguration()
        if (!configuration) return Effect.fail(closedBeforeSend())
        const userId = inputId(rawUserId)
        if (userId === undefined)
            return Effect.fail(
                new MessageError({
                    reason: "input",
                    outcome: "notDispatched",
                    inputValidation: inputValidationFailure(
                        "userId",
                        "format",
                        "User IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
                    ).detail,
                }),
            )
        if (typeof input !== "string" && !record(input))
            return Effect.fail(
                new MessageError({
                    reason: "input",
                    outcome: "notDispatched",
                    inputValidation: inputValidationFailure(
                        "input",
                        "type",
                        "Direct message input must be a string or an object",
                    ).detail,
                }),
            )
        // The send encoder rejects a messageReference first, reading it only once with the other fields
        return host.rest.send(configuration.token, userId, input, options, userId)
    })
}

export function deleteOwnMessagesOperation<M extends MessageCore>(
    host: ClientOperationHost<M>,
    channelId: string,
    options: unknown,
) {
    return suspendInput(() => {
        const configuration = host.state.activeConfiguration()
        if (!configuration) return Effect.fail(closedBeforeSend())
        const checked = ownDeletionOptions<RequestOptions>(options)
        if (checked instanceof InputValidationFailure)
            return Effect.fail(
                new MessageOperationError({
                    operation: "deleteOwnMessages",
                    reason: "input",
                    outcome: "notDispatched",
                    inputValidation: checked.detail,
                }),
            )
        return host.rest.deleteOwnMessages(configuration.token, channelId, checked)
    })
}

export function getCachedMessage<M extends MessageCore>(host: ClientOperationHost<M>, target: MessageReference) {
    return suspendInput((): Effect.Effect<M | undefined, ClientClosedError | MessageOperationError> => {
        if (host.state.closingOrClosed()) return Effect.fail(new ClientClosedError())
        const reference = snapshotReference(target)
        if (reference === undefined)
            return Effect.fail(
                new MessageOperationError({
                    operation: "messages.get",
                    reason: "input",
                    outcome: "notDispatched",
                    inputValidation: inputValidationFailure(
                        "target",
                        "format",
                        "Message targets require decimal id and channelId strings",
                    ).detail,
                }),
            )
        return Effect.sync(() => host.cache?.get(reference))
    })
}

function refreshTyping<M extends MessageCore>(
    host: ClientOperationHost<M>,
    sendTyping: (channelId: string, options?: RequestOptions) => Effect.Effect<void, MessageOperationFailure>,
    channelId: string,
    options?: RequestOptions,
): Effect.Effect<never, MessageOperationFailure> {
    return Effect.forever(
        Effect.raceFirst(
            Effect.sleep(typingRefreshMs),
            Deferred.await(host.typingClosed).pipe(Effect.andThen(Effect.fail(new ClientClosedError()))),
        ).pipe(Effect.andThen(sendTyping(channelId, options))),
    )
}

/**
 * Stop the refresh fiber and wait for it. Only a defect in the refresh work is returned to the caller, because an
 * expected refresh failure is already logged where it happened and never changes the task's result
 */
function stopTypingFiber(fiber: Fiber.Fiber<never, MessageOperationFailure>): Effect.Effect<void> {
    return Effect.uninterruptible(
        Fiber.interrupt(fiber).pipe(
            Effect.andThen(Fiber.await(fiber)),
            Effect.flatMap((exit) => {
                const reasons = Exit.isFailure(exit) ? exit.cause.reasons.filter((reason) => reason._tag === "Die") : []
                return reasons.length ? Effect.failCause(Cause.fromReasons<never>(reasons)) : Effect.void
            }),
        ),
    )
}

export function keepTypingOperation<M extends MessageCore, A, E, R>(
    host: ClientOperationHost<M>,
    sendTyping: (channelId: string, options?: RequestOptions) => Effect.Effect<void, MessageOperationFailure>,
    rawChannelId: string,
    task: Effect.Effect<A, E, R>,
    options?: RequestOptions,
): Effect.Effect<A, E | MessageOperationFailure, R> {
    // A valid ID is trimmed for the refreshes and the log, and an invalid one fails in the first typing request
    const channelId = inputId(rawChannelId) ?? rawChannelId
    if (!Effect.isEffect(task))
        return Effect.fail(
            new MessageOperationError({
                operation: "typing",
                reason: "input",
                outcome: "notDispatched",
                inputValidation: inputValidationFailure(
                    "task",
                    "type",
                    "The task passed to keepTyping must be an Effect",
                ).detail,
            }),
        )
    return Effect.uninterruptibleMask((restore) =>
        restore(sendTyping(channelId, options)).pipe(
            Effect.flatMap(() =>
                Effect.gen(function* () {
                    const id = Symbol("typing")
                    const started = Deferred.makeUnsafe<void>()
                    const refresh = yield* Effect.forkChild(
                        Deferred.await(started).pipe(
                            Effect.andThen(refreshTyping(host, sendTyping, channelId, options)),
                            Effect.tapError((error) =>
                                error instanceof ClientClosedError
                                    ? Effect.void
                                    : host.logging.logEffect({
                                          level: "warn",
                                          category: "rest",
                                          code: "rest.typingRefreshStopped",
                                          message: `The typing indicator refresh for channel ${channelId} stopped after a failure, so the indicator can expire before the task settles. The task keeps running and its result is unchanged`,
                                          fields: { channelId },
                                          error,
                                      }),
                            ),
                            Effect.ensuring(Effect.sync(() => host.typing.delete(id))),
                        ),
                    )
                    host.typing.set(id, refresh)
                    refresh.addObserver(() => host.typing.delete(id))
                    Deferred.doneUnsafe(started, Effect.void)
                    return yield* restore(task).pipe(
                        Effect.onExit(() =>
                            stopTypingFiber(refresh).pipe(Effect.ensuring(Effect.sync(() => host.typing.delete(id)))),
                        ),
                    )
                }),
            ),
        ),
    )
}

export function sendVoiceState<M extends MessageCore>(
    host: ClientOperationHost<M>,
    operation: VoiceOperation,
    build: () => GatewayVoiceStateUpdate | InputValidationFailure,
    options?: unknown,
): Effect.Effect<void, VoiceFailure> {
    return suspendMarked((): Effect.Effect<void, VoiceFailure> => {
        if (host.state.closingOrClosed()) return Effect.fail(new ClientClosedError())
        const payload = readCaller(build)
        if (payload instanceof InputValidationFailure)
            return Effect.fail(new VoiceError({ operation, reason: "input", inputValidation: payload.detail }))
        const guildId = payload.guild_id
        const optionError = readCaller(() => validateVoiceOptions(options))
        if (optionError)
            return Effect.fail(
                new VoiceError({ operation, reason: "input", guildId, inputValidation: optionError.detail }),
            )
        if (host.state.plan === undefined)
            return Effect.fail(new VoiceError({ operation, reason: "notReady", guildId }))
        const shardId = guildId === null ? 0 : guildShardId(guildId, host.state.plan.totalShards)
        const shard = host.state.shards.get(shardId)
        if (!shard) return Effect.fail(new VoiceError({ operation, reason: "notOwned", guildId, shardId }))
        if (shard.state !== "Connected" || shard.submit === undefined)
            return Effect.fail(new VoiceError({ operation, reason: "notReady", guildId, shardId }))
        return shard.submit(Opcode.voiceStateUpdate, payload, undefined, false).pipe(
            mapFailureCause(isSubmitFailure, (reason): VoiceFailure => {
                if (reason === "busy") return new VoiceError({ operation, reason: "busy", guildId, shardId })
                return host.state.closingOrClosed()
                    ? new ClientClosedError()
                    : new VoiceError({ operation, reason: "notReady", guildId, shardId })
            }),
        )
    })
}

const disconnectAllPayload: GatewayVoiceStateUpdate = Object.freeze({
    guild_id: null,
    channel_id: null,
    self_mute: false,
    self_deaf: false,
})

/** Send opcode 4 { guild_id: null, channel_id: null } on one specific shard or every ready local shard */
export function disconnectAllVoiceOperation<M extends MessageCore>(
    host: ClientOperationHost<M>,
    options?: unknown,
    allowSignal = false,
): Effect.Effect<void, VoiceFailure> {
    return suspendMarked((): Effect.Effect<void, VoiceFailure> => {
        if (host.state.closingOrClosed()) return Effect.fail(new ClientClosedError())
        const validated = readCaller(() => validateVoiceDisconnectAll(options, allowSignal))
        if (validated instanceof InputValidationFailure)
            return Effect.fail(
                new VoiceError({
                    operation: "voice.disconnectAll",
                    reason: "input",
                    inputValidation: validated.detail,
                }),
            )
        if (host.state.plan === undefined)
            return Effect.fail(
                new VoiceError({
                    operation: "voice.disconnectAll",
                    reason: "notReady",
                    shardId: validated.shardId ?? null,
                }),
            )
        const submitOnShard = (
            shardId: number,
            submit: (
                op: number,
                d: unknown,
                sent?: () => void,
                logApplication?: boolean,
            ) => Effect.Effect<void, SubmitFailure>,
        ): Effect.Effect<void, VoiceFailure> =>
            submit(Opcode.voiceStateUpdate, disconnectAllPayload, undefined, false).pipe(
                mapFailureCause(isSubmitFailure, (reason): VoiceFailure => {
                    if (reason === "busy")
                        return new VoiceError({ operation: "voice.disconnectAll", reason: "busy", shardId })
                    return host.state.closingOrClosed()
                        ? new ClientClosedError()
                        : new VoiceError({ operation: "voice.disconnectAll", reason: "notReady", shardId })
                }),
            )
        if (validated.shardId !== undefined) {
            const shard = host.state.shards.get(validated.shardId)
            if (!shard)
                return Effect.fail(
                    new VoiceError({
                        operation: "voice.disconnectAll",
                        reason: "notOwned",
                        shardId: validated.shardId,
                    }),
                )
            if (shard.state !== "Connected" || shard.submit === undefined)
                return Effect.fail(
                    new VoiceError({
                        operation: "voice.disconnectAll",
                        reason: "notReady",
                        shardId: validated.shardId,
                    }),
                )
            return submitOnShard(validated.shardId, shard.submit)
        }
        const readyShards: {
            readonly shardId: number
            readonly submit: NonNullable<
                (typeof host.state.shards extends ReadonlyMap<number, infer S> ? S : never)["submit"]
            >
        }[] = []
        for (const [shardId, shard] of host.state.shards) {
            if (shard.state === "Connected" && shard.submit !== undefined) {
                readyShards.push({ shardId, submit: shard.submit })
            }
        }
        if (readyShards.length === 0)
            return Effect.fail(new VoiceError({ operation: "voice.disconnectAll", reason: "notReady" }))
        return Effect.forEach(readyShards, ({ shardId, submit }) => submitOnShard(shardId, submit), {
            concurrency: "unbounded",
            discard: true,
        })
    })
}

/**
 * Validate and submit one application gateway command on a ready local shard.
 * JSON encoding is supplied by client.ts so its wire-serialization boundary stays registered there
 */
export function submitGatewayCommand<M extends MessageCore>(
    host: ClientOperationHost<M>,
    command: {
        readonly shardId: number
        readonly op: number
        readonly options?: unknown
        readonly encode: () => { readonly json: string | undefined } | { readonly failure: unknown }
    },
): Effect.Effect<void, GatewaySendFailure> {
    const { shardId, op, options, encode } = command
    // Only encoding the caller data is marked, so a throw from its getters or toJSON is an application fault
    return suspendMarked((): Effect.Effect<void, GatewaySendFailure> => {
        if (host.state.closingOrClosed()) return Effect.fail(new ClientClosedError())
        const validShard = typeof shardId === "number" && Number.isSafeInteger(shardId) && shardId >= 0
        const validOpcode = typeof op === "number" && Number.isSafeInteger(op) && op >= 0
        const input = (path: string, explanation: string, cause?: unknown) =>
            Effect.fail(
                new GatewaySendError({
                    reason: "input",
                    shardId: validShard ? shardId : null,
                    opcode: validOpcode ? op : null,
                    inputValidation: inputValidationFailure(path, path === "d" ? "format" : "type", explanation).detail,
                    cause,
                }),
            )
        if (!validShard) return input("shardId", "Shard IDs must be non-negative integers")
        if (!validOpcode) return input("op", "Opcodes must be non-negative integers")
        // Only the default API passes options, whose signal the operation executor reads
        const unsupported = record(options)
            ? readCaller(() => unsupportedKeyFailure(options, ["signal"], "options", "the gateway send options"))
            : undefined
        if (unsupported)
            return Effect.fail(
                new GatewaySendError({ reason: "input", shardId, opcode: op, inputValidation: unsupported.detail }),
            )
        if (reservedClientOpcodes.has(op))
            return Effect.fail(new GatewaySendError({ reason: "reserved", shardId, opcode: op }))
        const result = readCaller(encode)
        if ("failure" in result) return input("d", "Command data must be encodable as JSON", result.failure)
        const encoded = result.json
        if (encoded === undefined) return input("d", "Command data must be a JSON value. Use null for no data")
        if (Buffer.byteLength(`{"op":${op},"d":${encoded}}`) > maxClientPayloadBytes)
            return input("d", "The encoded command must be at most 16,384 bytes")
        const shard = host.state.shards.get(shardId)
        if (!shard) return Effect.fail(new GatewaySendError({ reason: "notOwned", shardId, opcode: op }))
        if (shard.state !== "Connected" || shard.submit === undefined)
            return Effect.fail(new GatewaySendError({ reason: "notReady", shardId, opcode: op }))
        // Fluxer limits raw member requests together with members.iterateChunks, so one counts there too, and in a
        // supervisor's account-wide window, from the moment the socket takes it, because a caller interrupted before it
        // resumes cannot withdraw a sent frame. It is counted, never refused
        const sent = op === Opcode.requestGuildMembers ? () => host.memberChunks.countSent() : undefined
        return shard.submit(op, JSON.parse(encoded), sent).pipe(
            mapFailureCause(isSubmitFailure, (reason): GatewaySendFailure => {
                if (reason === "busy") return new GatewaySendError({ reason: "busy", shardId, opcode: op })
                return host.state.closingOrClosed()
                    ? new ClientClosedError()
                    : new GatewaySendError({ reason: "notReady", shardId, opcode: op })
            }),
        )
    })
}
