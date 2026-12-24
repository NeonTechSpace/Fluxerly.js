/**
 * A model of one Fluxer message, its reactions and a bot with a reaction radio, in virtual time.
 * It follows fluxer_api/src/api/channel/services/interaction/MessageReactionService.ts at dceea4e2: Each spelling is its
 * own reaction, adding one that is there and removing one that is not change nothing and send no event, and a removal
 * answers the same either way. Events reach the bot in the order Fluxer stored the changes, after a random delay, and the
 * bot's subscriptions run one handler at a time as client.on does
 */
import { Effect, Exit, Scope } from "effect"
import { err, ok, type Result } from "neverthrow"
import { MessageOperationError } from "../../src/message-errors.js"
import { createReactionRadio, createReactionRadioEffect, type ReactionEventClient } from "../../src/panels.js"
import { reactions, type MessageReaction, type ReactionEmojiInput } from "../../src/reactions.js"
import { seededRandom, VirtualTime } from "./virtual-time.js"

const channelId = "1000"
const messageId = "7000"
const nameOf = (emoji: ReactionEmojiInput) => (typeof emoji === "string" ? emoji : emoji.name)

export interface ReactionModelOptions {
    readonly seed: number
    readonly mode: "default" | "native"
    /** Longest delay of one request, response, event or callback. Clicks are at most about as far apart */
    readonly maxDelay: number
    /** Whether the bot's client can read who reacted */
    readonly canRead: boolean
    /** Refuse some picks in canSelect */
    readonly guarded?: boolean
    /** Let some requests be refused, and lose the answer of others after Fluxer applied them */
    readonly faulty?: boolean
    /**
     * Pass events to handle and handleRemove in handlers of the bot's own instead of attaching the radio. The bot does not
     * wait for every handle call, and its removal handler does other work first
     */
    readonly ownHandlers?: boolean
}

export interface ReactionModelUser {
    readonly id: string
    /** What the bot holds for the user, as a role picker would */
    readonly role: string | undefined
    /** The options that the user's reactions on the message stand for */
    readonly options: readonly string[]
    /** The option of the user's last pick when only the bot removed it, although it was the newest choice */
    readonly lostPick: string | undefined
    /** Whether onDeselect named that option after the pick */
    readonly lossReported: boolean
}

export interface ReactionModelResult {
    readonly users: readonly ReactionModelUser[]
    readonly failures: readonly unknown[]
    readonly requests: { readonly reads: number; readonly removals: number; readonly needlessRemovals: number }
}

const choices = [
    { emoji: "🔴", value: "red" },
    { emoji: "❤️", value: "heart" },
    { emoji: "🟢", value: "green" },
] as const
const valueOf = (name: string) => choices.find((choice) => reactions.matches(choice.emoji, name))!.value

/** Click through one random conversation of users with the radio and report where everything settled */
export async function runReactionModel(options: ReactionModelOptions): Promise<ReactionModelResult> {
    const { mode, maxDelay, canRead, guarded = false, faulty = false, ownHandlers = false } = options
    const random = seededRandom(options.seed)
    const delay = () => Math.floor(random() * maxDelay)
    const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!
    const time = new VirtualTime()
    const failures: unknown[] = []
    const requests = { reads: 0, removals: 0, needlessRemovals: 0 }

    const users = ["31", "32", "33"].map((id) => ({
        id,
        stored: new Set<string>(),
        role: undefined as string | undefined,
        newest: undefined as { readonly name: string; readonly at: number; ended: boolean } | undefined,
        reports: [] as { readonly value: string; readonly at: number }[],
    }))
    const userOf = (id: string) => users.find((user) => user.id === id)!

    // Every subscription has a queue of its own and runs one handler at a time, so two of them can run events in another
    // order than they arrived. The receipt tells the order, as in EventContext
    interface Delivery {
        readonly reaction: MessageReaction
        readonly context: { readonly receipt: number }
    }
    const listeners = new Map<string, ((delivery: Delivery) => void)[]>()
    let receipts = 0
    const listen = (event: string, handler: (delivery: Delivery) => unknown) => {
        const waiting: Delivery[] = []
        let running = false
        const offer = async (delivery: Delivery) => {
            waiting.push(delivery)
            if (running) return
            running = true
            while (waiting.length > 0)
                try {
                    if (random() < 0.2) await time.sleep(delay())
                    await handler(waiting.shift()!)
                } catch (error) {
                    failures.push(error)
                }
            running = false
        }
        listeners.set(event, [...(listeners.get(event) ?? []), (delivery) => void offer(delivery)])
        return { close: () => undefined }
    }
    let delivered = 0
    const dispatch = (event: string, userId: string, name: string) => {
        delivered = Math.max(delivered, time.now + delay())
        const reaction: MessageReaction = Object.freeze({ id: messageId, channelId, userId, emoji: { name } })
        time.at(delivered, () => {
            const context = { receipt: ++receipts }
            for (const offer of listeners.get(event) ?? []) offer({ reaction, context })
        })
    }

    const add = (userId: string, name: string) => {
        const user = userOf(userId)
        if (user.stored.has(name)) return
        user.stored.add(name)
        user.newest = { name, at: time.now, ended: false }
        dispatch("messageReactionAdd", userId, name)
    }
    const remove = (userId: string, name: string) => {
        if (!userOf(userId).stored.delete(name)) return false
        dispatch("messageReactionRemove", userId, name)
        return true
    }

    const failure = (outcome: "rejected" | "unknown") =>
        new MessageOperationError({
            operation: "removeUserReaction",
            reason: outcome === "rejected" ? "rejected" : "network",
            outcome,
        })
    const removeRequest = async (
        emoji: ReactionEmojiInput,
        userId: string,
    ): Promise<Result<void, MessageOperationError>> => {
        requests.removals++
        const fault = faulty ? random() : 1
        await time.sleep(delay())
        if (fault >= 0.15 && !remove(userId, nameOf(emoji))) requests.needlessRemovals++
        await time.sleep(delay())
        return fault < 0.15 ? err(failure("rejected")) : fault < 0.3 ? err(failure("unknown")) : ok(undefined)
    }
    const readRequest = async (
        emoji: ReactionEmojiInput,
        userId: string,
    ): Promise<Result<boolean, MessageOperationError>> => {
        requests.reads++
        await time.sleep(delay())
        const answer = userOf(userId).stored.has(nameOf(emoji))
        await time.sleep(delay())
        return faulty && random() < 0.2 ? err(failure("rejected")) : ok(answer)
    }

    const canSelect = async (reaction: MessageReaction) => {
        await time.sleep(delay())
        if (!guarded || random() >= 0.2) return true
        const { newest } = userOf(reaction.userId)
        if (newest?.name === reaction.emoji.name) newest.ended = true
        return false
    }
    // The tier bot from the production patterns guide: Set on select, and clear exactly the reported tier on deselect
    const onSelect = async (reaction: MessageReaction, selection: { readonly value: string }) => {
        await time.sleep(delay())
        userOf(reaction.userId).role = selection.value
    }
    const onDeselect = async (reaction: MessageReaction, selection: { readonly value: string }) => {
        const user = userOf(reaction.userId)
        user.reports.push({ value: selection.value, at: time.now })
        await time.sleep(delay())
        if (user.role === selection.value) user.role = undefined
    }

    const scope = Scope.makeUnsafe()
    /** Handlers that a bot could write itself */
    const subscribe = (
        handle: (delivery: Delivery) => Promise<unknown>,
        handleRemove: (delivery: Delivery) => Promise<unknown>,
    ) => {
        listen("messageReactionAdd", (delivery) => {
            const handled = handle(delivery)
            if (random() < 0.5) return handled
            handled.catch((error: unknown) => failures.push(error))
            return undefined
        })
        listen("messageReactionRemove", async (delivery) => {
            await time.sleep(delay())
            await handleRemove(delivery)
        })
    }
    if (mode === "default") {
        const radio = createReactionRadio({
            client: {
                messages: {
                    removeUserReaction: (_message, emoji, userId) => removeRequest(emoji, userId),
                    ...(canRead
                        ? {
                              fetchHasReaction: (_message: unknown, emoji: ReactionEmojiInput, userId: string) =>
                                  readRequest(emoji, userId),
                          }
                        : {}),
                },
            },
            options: choices,
            canSelect,
            onSelect,
            onDeselect,
        })
        if (ownHandlers)
            subscribe(
                ({ reaction, context }) => radio.handle(reaction, undefined, context),
                ({ reaction, context }) => radio.handleRemove(reaction, undefined, context),
            )
        else
            radio.attach({
                on: (event: string, handler: (reaction: never, signal: undefined, context: unknown) => unknown) =>
                    listen(event, ({ reaction, context }) => handler(reaction as never, undefined, context)),
            } as ReactionEventClient)
    } else {
        const request = <A>(run: () => Promise<Result<A, MessageOperationError>>) =>
            Effect.flatMap(Effect.promise(run), (result) =>
                result.isOk() ? Effect.succeed(result.value) : Effect.fail(result.error),
            )
        const radio = createReactionRadioEffect({
            client: {
                messages: {
                    removeUserReaction: (_message, emoji, userId) => request(() => removeRequest(emoji, userId)),
                    ...(canRead
                        ? {
                              fetchHasReaction: (_message: unknown, emoji: ReactionEmojiInput, userId: string) =>
                                  request(() => readRequest(emoji, userId)),
                          }
                        : {}),
                },
            },
            options: choices,
            canSelect: (reaction) => Effect.promise(() => canSelect(reaction)),
            onSelect: (reaction, selection) => Effect.promise(() => onSelect(reaction, selection)),
            onDeselect: (reaction, selection) => Effect.promise(() => onDeselect(reaction, selection)),
        })
        if (ownHandlers)
            subscribe(
                ({ reaction, context }) => Effect.runPromise(radio.handle(reaction, context)),
                ({ reaction, context }) => Effect.runPromise(radio.handleRemove(reaction, context)),
            )
        else
            await Effect.runPromise(
                radio
                    .attach({
                        on: (
                            event: string,
                            handler: (reaction: never, context: unknown) => Effect.Effect<unknown, unknown, never>,
                        ) =>
                            Effect.sync(() => {
                                listen(event, ({ reaction, context }) =>
                                    Effect.runPromise(handler(reaction as never, context)),
                                )
                                return { close: () => Effect.void }
                            }),
                    } as never)
                    .pipe(Scope.provide(scope)),
            )
    }

    for (const user of users) {
        // Half of the users picked before this process started, some of them through an older SDK's spelling
        if (random() < 0.5) {
            const name = pick(canRead ? ["🔴", "❤️", "❤", "🟢"] : ["🔴", "❤️", "🟢"])
            user.stored.add(name)
            user.role = valueOf(name)
        }
        let at = 0
        for (let click = 1 + Math.floor(random() * 6); click > 0; click--) {
            at += delay()
            time.at(at, () => {
                const present = [...user.stored]
                if (present.length > 0 && random() < 0.35) {
                    const name = pick(present)
                    remove(user.id, name)
                    if (user.newest?.name === name) user.newest.ended = true
                } else add(user.id, pick(choices).emoji)
            })
        }
    }
    await time.finish()
    await Effect.runPromise(Scope.close(scope, Exit.void))

    return {
        users: users.map((user) => {
            const { newest } = user
            const chosen = [...new Set([...user.stored].map(valueOf))]
            const last = newest === undefined || newest.ended ? undefined : valueOf(newest.name)
            const lost = last === undefined || chosen.includes(last) ? undefined : last
            return {
                id: user.id,
                role: user.role,
                options: chosen,
                lostPick: lost,
                lossReported: user.reports.some((report) => report.value === lost && report.at >= newest!.at),
            }
        }),
        failures,
        requests,
    }
}
