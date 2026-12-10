/**
 * Binding helpers shared by the default and native API binders without importing neverthrow.
 * Invariant: Synchronous local lookups throw typed operation errors for misuse, map ClientClosedError to undefined when
 * closedAsAbsent is set, and wrap defects or interruption in SdkDefect naming the public operation.
 * Implements [SDK contracts: Results and failures](/docs/SDK-CONTRACTS.md#results-and-failures)
 */
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { ConfigurationError, SdkDefect, type ClientClosedError, type Operation } from "#sdk/errors"
import { causeReasons } from "#sdk/internal/defects"
import type { MessageReaction, MessageReactionBatch } from "#sdk/reactions"

/**
 * Run a local cache lookup or pure calculation and return its value directly.
 * Input misuse throws the operation's own error, and defects or interruption throw SdkDefect.
 * With closedAsAbsent, a closing or closed client has no cache and reads undefined instead of failing
 */
export function localValue<A, E>(effect: Effect.Effect<A, E>, operation: Operation, closedAsAbsent: true): A | undefined
export function localValue<A, E>(effect: Effect.Effect<A, E>, operation: Operation): A
export function localValue<A, E>(effect: Effect.Effect<A, E>, operation: Operation, closedAsAbsent = false) {
    const exit = Effect.runSyncExit(effect)
    if (Exit.isSuccess(exit)) return exit.value
    if (Cause.hasDies(exit.cause) || Cause.hasInterrupts(exit.cause))
        throw new SdkDefect(operation, causeReasons(exit.cause))
    const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
    if (failure?._tag !== "Fail") throw new SdkDefect(operation, causeReasons(exit.cause))
    if (closedAsAbsent && isClientClosed(failure.error)) return undefined
    throw failure.error
}

/** Whether a failure is the closing-client failure that a cache lookup reads as an absent entry */
export const isClientClosed = (error: unknown): error is ClientClosedError =>
    typeof error === "object" && error !== null && (error as { _tag?: unknown })._tag === "ClientClosedError"

/** Validate `onReactionAdd` options and read `ignoreSelf` once */
export function parseOnReactionAddOptions(options: unknown): { readonly ignoreSelf: boolean } | ConfigurationError {
    if (options === undefined) return { ignoreSelf: false }
    if (typeof options !== "object" || options === null || Array.isArray(options))
        return new ConfigurationError("eventOptions", "Reaction listener options must be an object")
    const record = options as Record<string, unknown>
    for (const key of Object.keys(record)) {
        if (key !== "ignoreSelf")
            return new ConfigurationError("eventOptions", `Reaction listener option "${key}" is not supported`)
    }
    const ignoreSelf = record.ignoreSelf
    if (ignoreSelf !== undefined && typeof ignoreSelf !== "boolean")
        return new ConfigurationError("eventOptions", 'The option "ignoreSelf" must be a boolean')
    return { ignoreSelf: ignoreSelf === true }
}

/** Expand a batched `messageReactionAddMany` payload into individual frozen `MessageReaction` snapshots */
export function expandReactionBatch(batch: MessageReactionBatch): readonly MessageReaction[] {
    return batch.reactions.map((item) =>
        Object.freeze({
            channelId: batch.channelId,
            id: batch.id,
            ...(batch.guildId !== undefined ? { guildId: batch.guildId } : {}),
            ...(batch.sessionId !== undefined ? { sessionId: batch.sessionId } : {}),
            userId: item.userId,
            emoji: item.emoji,
            ...(item.member !== undefined ? { member: item.member } : {}),
        }),
    )
}
