/**
 * Reaction confirmation: One prompt message with approve and cancel reactions read through one reaction collector.
 * Invariant: Options and connection readiness are checked before sending the prompt, the collector is registered before
 * adding bot reactions, and both bot reactions are removed once listening ends, however it ends. A failure, cancellation
 * or interruption wins over a later cleanup failure.
 * Implements [SDK contracts: Results and failures](/docs/SDK-CONTRACTS.md#results-and-failures)
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type { MessageBuilder } from "#sdk/builders"
import { CollectorError } from "#sdk/collectors"
import { ClientClosedError, ConfigurationError } from "#sdk/errors"
import type { MessageCore, MessageInput } from "#sdk/messages"
import type { ConfirmFailure, ConfirmOptions, ConfirmResult } from "#sdk/reaction-confirm"
import type { PageTurners } from "#sdk/reaction-pages"
import type { MessageReaction, ReactionEmojiInput } from "#sdk/reactions"
import type { ClientOwner } from "./client.js"
import { collectorBudgetMessage } from "./collector-engine.js"
import { record } from "./decode/primitives.js"
import { readInput } from "./defects.js"
import { collectReactions } from "./reaction-collector.js"
import { milliseconds, pageUsers } from "./reaction-pages.js"
import {
    matchesResolvedEmoji,
    resolveReactionEmoji,
    sameResolvedEmoji,
    type ResolvedReactionEmoji,
} from "./reactions.js"
import { unsupportedKeyHint } from "./suggest.js"

const defaultApprove = "✅"
const defaultCancel = "❌"
const optionKeys = ["users", "approveEmoji", "cancelEmoji", "timeoutMs", "signal"]
const emojiHint =
    'Pass a Unicode emoji such as "✅", custom markup such as "<:name:123>", or an object such as { id, name }'

interface Settings {
    readonly users: PageTurners
    readonly approve: ResolvedReactionEmoji
    readonly cancel: ResolvedReactionEmoji
    readonly timeoutMs: number
}

function settings(options: unknown): Settings | ConfigurationError {
    const input = options === undefined ? {} : options
    if (!record(input)) return new ConfigurationError("confirmOptions", "Confirmation options must be an object")
    const unsupported = Object.keys(input).find((key) => !optionKeys.includes(key))
    if (unsupported !== undefined)
        return new ConfigurationError(
            "confirmOptions",
            `Unsupported confirmation option ${JSON.stringify(unsupported)}`,
            {
                hint: unsupportedKeyHint(unsupported, optionKeys),
            },
        )
    const { users, timeoutMs = 60_000 } = input
    if (!milliseconds(timeoutMs)) return new ConfigurationError("timeoutMs", collectorBudgetMessage("timeoutMs"))
    const approveInput = (input.approveEmoji === undefined ? defaultApprove : input.approveEmoji) as ReactionEmojiInput
    const cancelInput = (input.cancelEmoji === undefined ? defaultCancel : input.cancelEmoji) as ReactionEmojiInput
    const approve = resolveReactionEmoji(approveInput)
    if (approve === undefined)
        return new ConfigurationError(
            "approveEmoji",
            "Confirmation approveEmoji must be Unicode, custom emoji markup or an emoji identity",
            { hint: emojiHint },
        )
    const cancel = resolveReactionEmoji(cancelInput)
    if (cancel === undefined)
        return new ConfigurationError(
            "cancelEmoji",
            "Confirmation cancelEmoji must be Unicode, custom emoji markup or an emoji identity",
            { hint: emojiHint },
        )
    if (sameResolvedEmoji(approve, cancel))
        return new ConfigurationError("cancelEmoji", "Confirmation approveEmoji and cancelEmoji must be different")
    let allowed: PageTurners
    let trimmedUsers: readonly string[] | undefined
    if (typeof users === "function") allowed = users as PageTurners
    else if ((trimmedUsers = pageUsers(users)) !== undefined) allowed = trimmedUsers
    else
        return new ConfigurationError(
            "users",
            users === undefined
                ? 'The confirmation option "users" is required, as a list of user IDs or a check such as () => true'
                : 'The confirmation option "users" must be a list of decimal user IDs or a function',
        )
    return { users: allowed, approve, cancel, timeoutMs }
}

/**
 * Send a prompt message, add approve and cancel reactions, wait for the first allowed reaction addition or timeout,
 * and remove both bot reactions once listening ends. Command contexts supply their author through askerPageOptions
 */
export function confirm<M extends MessageCore>(
    owner: ClientOwner<M>,
    channelId: string,
    input: MessageInput | MessageBuilder<true> | string,
    options: ConfirmOptions | undefined,
): Effect.Effect<ConfirmResult<M>, ConfirmFailure> {
    return Effect.gen(function* () {
        const config = yield* readInput(() => settings(options))
        if (config instanceof ConfigurationError) return yield* Effect.fail(config)
        if (owner.state === "Closing" || owner.state === "Closed") return yield* Effect.fail(new ClientClosedError())
        if (owner.state !== "Connected") return yield* Effect.fail(new CollectorError("notConnected"))
        const prompt = yield* owner.send(channelId, input)
        return yield* listen(owner, prompt, config)
    })
}

function listen<M extends MessageCore>(
    owner: ClientOwner<M>,
    prompt: M,
    config: Settings,
): Effect.Effect<ConfirmResult<M>, ConfirmFailure> {
    const target = { id: prompt.id, channelId: prompt.channelId }
    const botId = prompt.author.id
    const { users, approve, cancel } = config
    const choices = [approve, cancel] as const
    // The users check is application code, so the collector reports its throws and non-boolean returns as filter failures
    const filter = (reaction: MessageReaction) =>
        reaction.userId !== botId && (typeof users === "function" ? users(reaction) : users.includes(reaction.userId))
    return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
            const registered = yield* collectReactions(
                owner,
                target,
                {
                    maxReactions: 1,
                    timeoutMs: config.timeoutMs,
                    emoji: choices,
                    filter,
                    ...(prompt.guildId === undefined ? {} : { guildId: prompt.guildId }),
                },
                false,
            )
            const exit = yield* Effect.exit(
                restore(
                    Effect.gen(function* () {
                        // Add bot reactions concurrently with collection so a stalled reaction write stops when the collector ends
                        const addChoices = Effect.gen(function* () {
                            for (const emoji of choices) yield* owner.reaction("addReaction", target, emoji)
                            return yield* Effect.never
                        })
                        const ended = yield* Effect.raceFirst(Deferred.await(registered.closed), addChoices)
                        const picked = ended.reactions[0]
                        if (picked === undefined)
                            return Object.freeze({
                                confirmed: false,
                                reason: "timeout" as const,
                                message: prompt,
                                userId: null,
                            })
                        const confirmed = matchesResolvedEmoji(picked.emoji, approve)
                        return Object.freeze({
                            confirmed,
                            reason: confirmed ? ("confirmed" as const) : ("cancelled" as const),
                            message: prompt,
                            userId: picked.userId,
                        })
                    }),
                ),
            )
            registered.stop()
            yield* Effect.exit(Deferred.await(registered.closed))
            let removal: ConfirmFailure | undefined
            let defects: Cause.Cause<never> = Cause.empty
            for (const emoji of choices) {
                const removed = yield* Effect.exit(owner.reaction("removeReaction", target, emoji))
                if (Exit.isSuccess(removed)) continue
                const failed = removed.cause.reasons.find((reason) => reason._tag === "Fail")
                if (failed?._tag === "Fail") removal ??= failed.error
                defects = Cause.combine(
                    defects,
                    Cause.fromReasons<never>(removed.cause.reasons.filter((reason) => reason._tag === "Die")),
                )
            }
            if (Exit.isFailure(exit)) return yield* Effect.failCause(Cause.combine(exit.cause, defects))
            if (defects.reasons.length) return yield* Effect.failCause(defects)
            if (removal !== undefined) return yield* Effect.fail(removal)
            return exit.value
        }),
    )
}
