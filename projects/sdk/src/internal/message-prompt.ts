/**
 * Register before sending so a gateway reply can beat the HTTP response. Pending replies are bounded and
 * never reach application code until the prompt ID, channel and author have all matched
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type { MessageBuilder } from "#sdk/builders"
import { CollectorError } from "#sdk/collectors"
import { ClientClosedError, ConfigurationError } from "#sdk/errors"
import type { AskFailure, AskResult, ChannelAskOptions } from "#sdk/message-prompt"
import type { MessageCore, MessageInput } from "#sdk/messages"
import type { ClientOwner } from "./client.js"
import { collect, type MessageCollector } from "./collector.js"
import { collectorBudgetMessage } from "./collector-engine.js"
import { inputGatewayId, record } from "./decode/primitives.js"
import { readInput } from "./defects.js"
import { holdsReason } from "./effect-failures.js"
import { withInstanceUrlRule } from "./field-text.js"
import { discardInvalidCallbackReturn } from "./invalid-callback-return.js"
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
        const early: { target: string; message: M }[] = []
        let bytes = 0
        let collector: MessageCollector<M>
        const filter = (message: M) => {
            if (message.author.id !== userId || message.author.isBot) return false
            const target = replyTarget(message)
            if (target === undefined) return false
            if (prompt) return target === prompt.id && claim(message)
            // A concurrent question with the same nonce may claim an earlier reply to this target
            bytes += Buffer.byteLength(JSON.stringify(message))
            if (early.length >= maxEarlyReplies)
                collector.fail(new CollectorError("overflow", "maxPendingMessages", maxEarlyReplies))
            else if (bytes > maxEarlyBytes)
                collector.fail(new CollectorError("overflow", "maxPendingBytes", maxEarlyBytes))
            else early.push({ target, message })
            return false
        }

        const end = yield* Effect.acquireUseRelease(
            collect(owner, channelId, { filter, timeoutMs }),
            (registered) => {
                collector = registered
                let sendCause: Cause.Cause<AskFailure> | undefined
                const send = Effect.gen(function* () {
                    // A draining client can still send, but no new reply can reach its collector
                    if (!owner.events.accepting) return yield* Effect.fail(new ClientClosedError())
                    const sent = yield* withInstanceUrlRule(owner.send(channelId, input), owner.instance.hosted)
                    prompt = sent
                    earlyReply = early.find(({ target, message }) => target === sent.id && claim(message))?.message
                    early.length = 0
                    if (earlyReply) registered.stop()
                    return yield* Effect.never
                })
                // The race waits for an interrupted send but discards its cleanup cause. Keep any missing reasons
                return Effect.raceFirst(
                    Deferred.await(registered.closed),
                    Effect.onErrorIf(send, Cause.hasDies, (cause) => {
                        sendCause = cause
                        return Effect.void
                    }),
                ).pipe(
                    Effect.onExit((exit) => {
                        if (!sendCause) return Effect.void
                        const missing = sendCause.reasons.filter(
                            (reason) => !Exit.isFailure(exit) || !holdsReason(exit.cause, reason),
                        )
                        return missing.length ? Effect.failCause(Cause.fromReasons(missing)) : Effect.void
                    }),
                )
            },
            (registered) =>
                Effect.sync(() => {
                    registered.stop()
                    early.length = 0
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
