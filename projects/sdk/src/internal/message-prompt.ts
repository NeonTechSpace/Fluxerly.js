/**
 * Register before sending so a gateway reply can beat the HTTP response. Pending replies are bounded and
 * never reach application code until the prompt ID, channel and author have all matched
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import type { MessageBuilder } from "#sdk/builders"
import { CollectorError } from "#sdk/collectors"
import { ConfigurationError } from "#sdk/errors"
import type { AskFailure, AskResult, ChannelAskOptions } from "#sdk/message-prompt"
import type { MessageCore, MessageInput } from "#sdk/messages"
import type { ClientOwner } from "./client.js"
import { collect, type MessageCollector } from "./collector.js"
import { collectorBudgetMessage } from "./collector-engine.js"
import { inputGatewayId, record } from "./decode/primitives.js"
import { readInput } from "./defects.js"
import { discardInvalidCallbackReturn } from "./invalid-callback-return.js"
import { withInstanceUrlRule } from "./field-text.js"
import { isThenable } from "./logging.js"
import { replyTarget } from "./message-fields.js"
import { milliseconds } from "./reaction-pages.js"
import { unsupportedKeyHint } from "./suggest.js"

const optionKeys = ["userId", "parse", "timeoutMs", "signal"]
const maxEarlyReplies = 256
const maxEarlyBytes = 4_194_304

// Fluxer can return the same prompt for a repeated nonce. Concurrent collectors see the same frozen
// gateway observation, so only one question may claim it, even when both sends returned that prompt
const claimed = new WeakSet<MessageCore>()
function claim(reply: MessageCore): boolean {
    if (claimed.has(reply)) return false
    claimed.add(reply)
    return true
}

function settings<A>(options: ChannelAskOptions<A>) {
    if (!record(options)) return new ConfigurationError("askOptions", "Question options must be an object")
    const unsupported = Object.keys(options).find((key) => !optionKeys.includes(key))
    if (unsupported !== undefined)
        return new ConfigurationError("askOptions", `Unsupported question option ${JSON.stringify(unsupported)}`, {
            hint: unsupportedKeyHint(unsupported, optionKeys),
        })
    const userId = inputGatewayId(options.userId)
    if (userId === undefined) return new ConfigurationError("userId", "A question requires a positive decimal user ID")
    const { timeoutMs = 60_000, parse } = options
    if (!milliseconds(timeoutMs)) return new ConfigurationError("timeoutMs", collectorBudgetMessage("timeoutMs"))
    if (parse !== undefined && typeof parse !== "function")
        return new ConfigurationError("parse", "The answer parser must be a function")
    return { userId, timeoutMs, parse }
}

export function ask<M extends MessageCore, A>(
    owner: ClientOwner<M>,
    channelId: string,
    input: MessageInput | MessageBuilder<true> | string,
    options: ChannelAskOptions<A>,
): Effect.Effect<AskResult<M, A>, AskFailure> {
    return Effect.gen(function* () {
        const config = yield* readInput(() => settings(options))
        if (config instanceof ConfigurationError) return yield* Effect.fail(config)
        const { userId, timeoutMs, parse } = config
        let prompt: M | undefined
        let earlyReply: M | undefined
        const early = new Map<string, M>()
        let bytes = 0
        let collector: MessageCollector<M>
        const filter = (message: M) => {
            if (message.author.id !== userId || message.author.isBot) return false
            const target = replyTarget(message)
            if (target === undefined) return false
            if (prompt) return target === prompt.id && claim(message)
            // Only the first reply to each possible target matters. Don't let an unrelated reply take the only slot
            if (early.has(target)) return false
            bytes += Buffer.byteLength(JSON.stringify(message))
            if (early.size >= maxEarlyReplies)
                collector.fail(new CollectorError("overflow", "maxPendingMessages", maxEarlyReplies))
            else if (bytes > maxEarlyBytes)
                collector.fail(new CollectorError("overflow", "maxPendingBytes", maxEarlyBytes))
            else early.set(target, message)
            return false
        }

        const end = yield* Effect.acquireUseRelease(
            collect(owner, channelId, { filter, timeoutMs }),
            (registered) => {
                collector = registered
                const send = Effect.gen(function* () {
                    prompt = yield* withInstanceUrlRule(owner.send(channelId, input), owner.instance.hosted)
                    earlyReply = early.get(prompt.id)
                    early.clear()
                    if (earlyReply && claim(earlyReply)) registered.stop()
                    return yield* Effect.never
                })
                // A failed send stops the collector. Closing or timing out the collector interrupts a stalled write
                return Effect.raceFirst(Deferred.await(registered.closed), send)
            },
            (registered) =>
                Effect.sync(() => {
                    registered.stop()
                    early.clear()
                }),
        )
        const reply = end.reason === "stopped" ? earlyReply : end.messages[0]
        if (!prompt || !reply) return Object.freeze({ reason: "timeout" as const, message: prompt ?? null })
        const value = parse ? yield* readInput(() => parse(reply.content)) : (reply.content as A)
        if (value === undefined) return Object.freeze({ reason: "invalid" as const, message: prompt, reply })
        if (yield* readInput(() => Effect.isEffect(value) || isThenable(value))) {
            discardInvalidCallbackReturn(value)
            return yield* Effect.fail(new ConfigurationError("parse", "The answer parser must return synchronously"))
        }
        return Object.freeze({ reason: "answered" as const, message: prompt, reply, value })
    })
}
