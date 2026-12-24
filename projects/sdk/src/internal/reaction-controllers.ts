/**
 * Reaction controllers: The state machines behind the reaction radio and the reaction action bar of both APIs.
 * Invariant: What the radio believes is on a message changes only with an event, a read or a confirmed removal, in the
 * order it learned them, so a pick counts only while its reaction is still there. Everything one user does on one message
 * runs one at a time, and every choice that counted ends with a newer choice or with onDeselect.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Result from "effect/Result"
import { errors } from "#sdk/error-tools"
import type {
    EchoSuppressor,
    ReactionActionOutcome,
    ReactionDeselectReason,
    ReactionRadioOutcome,
    ReactionRadioSelection,
} from "#sdk/panels"
import { reactions, type MessageReaction, type ReactionEmoji, type ReactionEmojiInput } from "#sdk/reactions"

/** Users whose reactions a radio remembers. An evicted user counts as unknown again, as after a restart */
const maxTrackedUsers = 4_096

/**
 * What a controller needs from one API style. E is a client failure, which controllers report and survive, while EC is a
 * failure of an application callback, which ends the call it belongs to
 */
export interface ReactionDriver<E, EC, R> {
    /** The bot's own user ID, once known */
    readonly self: Effect.Effect<string | undefined, EC, R>
    readonly remove: (
        reaction: MessageReaction,
        emoji: ReactionEmojiInput,
    ) => Effect.Effect<Result.Result<void, E>, EC, R>
    readonly onRemoveError?:
        ((error: E, reaction: MessageReaction, emoji: ReactionEmojiInput) => Effect.Effect<unknown, EC, R>) | undefined
}

/** The radio's part of a driver: One read and the application callbacks */
export interface RadioDriver<E, EC, R> extends ReactionDriver<E, EC, R> {
    /** Whether the reacting user has this reaction now. Absent when the client cannot read it */
    readonly has?:
        | ((reaction: MessageReaction, emoji: ReactionEmojiInput) => Effect.Effect<Result.Result<boolean, E>, EC, R>)
        | undefined
    readonly canSelect?:
        ((reaction: MessageReaction, selection: ReactionRadioSelection) => Effect.Effect<boolean, EC, R>) | undefined
    readonly onSelect?:
        ((reaction: MessageReaction, selection: ReactionRadioSelection) => Effect.Effect<unknown, EC, R>) | undefined
    readonly onDeselect?:
        | ((
              reaction: MessageReaction,
              selection: ReactionRadioSelection,
              reason: ReactionDeselectReason,
          ) => Effect.Effect<unknown, EC, R>)
        | undefined
}

/** Message and user filters shared by both controllers */
export interface ReactionFilter {
    readonly channelId: string | undefined
    readonly messageId: string | undefined
}

const passes = (filter: ReactionFilter, reaction: MessageReaction) =>
    (filter.channelId === undefined || reaction.channelId === filter.channelId) &&
    (filter.messageId === undefined || reaction.id === filter.messageId)

/** The exact emoji of a reaction event as request input, which is plain text for a Unicode emoji */
const eventEmoji = (emoji: ReactionEmoji): ReactionEmojiInput => (emoji.id === undefined ? emoji.name : emoji)

/** Fluxer keeps each Unicode spelling as its own reaction, so this key tells spellings apart, unlike reactions.key */
function exactKey(emoji: ReactionEmojiInput): string {
    if (typeof emoji === "string") return emoji
    return "id" in emoji && emoji.id ? `custom:${emoji.id}` : emoji.name
}

/**
 * The spellings an option can have on a message the radio has seen no reaction from. Earlier SDK versions added Unicode
 * reactions without U+FE0F, and Fluxer keeps the two spellings as separate reactions
 */
function possibleSpellings(emoji: ReactionEmojiInput): readonly ReactionEmojiInput[] {
    if (typeof emoji !== "string") return [emoji]
    return [...new Set([emoji, reactions.normalizeUnicode(emoji)])]
}

/** Register the echo of one removal before it is sent, run it and take the echo back when Fluxer surely changed nothing */
function removeWithEcho<E, EC, R>(input: {
    readonly driver: ReactionDriver<E, EC, R>
    readonly echoes: EchoSuppressor
    readonly echoKey: string | undefined
    readonly reaction: MessageReaction
    readonly emoji: ReactionEmojiInput
}) {
    const { driver, echoes, echoKey, reaction, emoji } = input
    return Effect.suspend(() => {
        if (echoKey !== undefined) echoes.expect(echoKey)
        return Effect.map(driver.remove(reaction, emoji), (result) => {
            if (Result.isSuccess(result)) return { result, applied: true, revoked: false }
            const outcome = errors.outcome(result.failure)
            const applied = outcome !== "notDispatched" && outcome !== "rejected"
            return { result, applied, revoked: !applied && echoKey !== undefined && echoes.consume(echoKey) }
        })
    })
}

/** Finish the cleanup of a reaction whose callback failed, then fail with the callback's cause and any cleanup failure */
const failAfter = <EC, EC2, R>(cause: Cause.Cause<EC>, cleanUp: Effect.Effect<unknown, EC2, R>) =>
    Effect.flatMap(Effect.exit(cleanUp), (exit) =>
        Effect.failCause<EC | EC2>(Exit.isFailure(exit) ? Cause.combine(cause, exit.cause) : cause),
    )

/** Handle every entry of a batch in order. A failed entry does not stop the ones after it, and its cause is kept */
export const handleEach = <I, A, E, R>(entries: readonly I[], handle: (entry: I) => Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
        const results: A[] = []
        const causes: Cause.Cause<E>[] = []
        for (const entry of entries) {
            const exit = yield* Effect.exit(handle(entry))
            if (Exit.isSuccess(exit)) results.push(exit.value)
            else causes.push(exit.cause)
        }
        return { results: Object.freeze(results), causes }
    })

/**
 * Learn each event once, whichever of two subscriptions sees it first. Both receive the same event object, and the one
 * that handles it takes what was learned
 */
export function learnOnce<I extends object, A, E, R>(
    learn: (event: I, receipt: number | undefined) => Effect.Effect<A, E, R>,
) {
    const learned = new WeakMap<I, { readonly value: A } | "taken">()
    return {
        ahead: (event: I, receipt: number | undefined): Effect.Effect<void, E, R> =>
            Effect.suspend(() => {
                if (learned.get(event) !== "taken")
                    return Effect.map(learn(event, receipt), (value) => void learned.set(event, { value }))
                learned.delete(event)
                return Effect.void
            }),
        take: (event: I, receipt: number | undefined): Effect.Effect<A, E, R> =>
            Effect.suspend(() => {
                const known = learned.get(event)
                if (known !== undefined && known !== "taken") {
                    learned.delete(event)
                    return Effect.succeed(known.value)
                }
                learned.set(event, "taken")
                return learn(event, receipt)
            }),
    }
}

/** The action bar's work for one reaction: Run the matching action, then take the reaction back */
export function actionBar<E, EC, R>(input: {
    readonly driver: ReactionDriver<E, EC, R>
    readonly filter: ReactionFilter
    readonly echoes: EchoSuppressor
    readonly echoKeyOf: (reaction: MessageReaction, emoji: ReactionEmojiInput) => string | undefined
    readonly removeReaction: boolean
    readonly actions: readonly {
        readonly key: string
        readonly emoji: ReactionEmojiInput
        readonly run: (reaction: MessageReaction) => Effect.Effect<unknown, EC, R>
    }[]
}): (reaction: MessageReaction) => Effect.Effect<ReactionActionOutcome<E>, EC, R> {
    const { driver, filter, echoes, echoKeyOf, removeReaction, actions } = input
    const ignored = Object.freeze({ handled: false, removed: false })
    return (reaction) =>
        Effect.gen(function* () {
            if (!passes(filter, reaction)) return ignored
            const self = yield* driver.self
            if (self !== undefined && reaction.userId === self) return ignored
            const matched = actions.find((action) => reactions.matches(action.emoji, reaction.emoji))
            if (matched === undefined) return ignored

            const finish = Effect.gen(function* () {
                if (!removeReaction) return Object.freeze({ handled: true, matchedKey: matched.key, removed: false })
                const emoji = eventEmoji(reaction.emoji)
                const echoKey = echoKeyOf(reaction, emoji)
                const { result } = yield* removeWithEcho({ driver, echoes, echoKey, reaction, emoji })
                if (Result.isSuccess(result))
                    return Object.freeze({ handled: true, matchedKey: matched.key, removed: true })
                if (driver.onRemoveError !== undefined) yield* driver.onRemoveError(result.failure, reaction, emoji)
                return Object.freeze({
                    handled: true,
                    matchedKey: matched.key,
                    removed: false,
                    removeError: result.failure,
                })
            })
            const ran = yield* Effect.exit(matched.run(reaction))
            // Without this removal the user would have to take the reaction back before trying again
            return yield* Exit.isFailure(ran) ? failAfter(ran.cause, finish) : finish
        })
}

/** What the radio knows about one user's reaction in one spelling */
interface TrackedReaction {
    readonly emoji: ReactionEmojiInput
    /** Canonical key of the option it belongs to */
    readonly option: string
    /** Whether it is on the message, as last learned. Undefined until anything showed it */
    present: boolean | undefined
    /** When the newest addition and the newest removal were learned. Zero before any */
    added: number
    removed: number
    /** Client receipts of the newest addition and removal events. Zero without one, which no known receipt is below */
    addReceipt: number
    removeReceipt: number
    /** When the radio last sent a removal that can have taken a pick made since. Zero once a later pick counted */
    cleared: number
    /** Whether such a removal is still on its way */
    clearing: boolean
    /** Whether the radio sent it without knowing that the reaction was there, so only its event tells */
    guessed: boolean
    /** Whether an addition was seen whose removal was not, and whether one before the newest addition still is */
    open: boolean
    reopened: boolean
    /**
     * Whether an addition alone does not prove that the reaction is still there, because one of the radio's removals may
     * have taken it or its removal was seen first. A read settles it
     */
    doubtful: boolean
    /** Echoes registered, and the removal events that handleRemove and isSelfEcho saw, since the newest addition */
    expected: number
    received: number
    consumed: number
}

/** What the radio remembers about one user on one message */
interface RadioUser {
    readonly reactions: Map<string, TrackedReaction>
    /** Choices the application may have acted on that neither a newer choice nor onDeselect ended yet */
    readonly told: Map<string, ReactionRadioSelection>
    /** Whether told is complete. Before the first accepted pick, the application may know choices from an earlier run */
    known: boolean
    /** Settles when every call for this user so far has finished */
    tail: Promise<void> | undefined
}

/** One addition of an option, placed in the order the radio learned it */
export interface RadioPick {
    readonly reaction: MessageReaction
    readonly choice: ReactionRadioSelection
    readonly user: RadioUser
    readonly entry: TrackedReaction
    readonly arrival: number
}

export interface RadioMachine<E, EC, R> {
    /**
     * Learn one addition at once. Undefined when it is not a pick of this radio. Additions and removals come through
     * different subscriptions, which can run in another order than the events arrived, so the receipt of the event
     * decides when the client gave one
     */
    readonly learnAdd: (reaction: MessageReaction, receipt?: number) => Effect.Effect<RadioPick | undefined, EC, R>
    /** Handle one learned pick after the user's earlier ones */
    readonly pick: (pick: RadioPick | undefined) => Effect.Effect<ReactionRadioOutcome<E>, EC, R>
    /** Learn one removal at once. Undefined when it does not concern this radio */
    readonly learnRemove: (reaction: MessageReaction, receipt?: number) => Effect.Effect<RadioUser | undefined, EC, R>
    /** Report the choices that a learned removal ended, after the user's earlier picks */
    readonly removal: (user: RadioUser | undefined, reaction: MessageReaction) => Effect.Effect<void, EC, R>
    readonly isSelfEcho: (reaction: MessageReaction) => boolean
}

/**
 * The exclusive choice of a reaction radio
 *
 * Fluxer answers a removal that finds nothing like one that worked, sends an event only for a change, and strips the
 * session ID that could mark the bot's own removals (fluxer_api/src/api/channel/services/interaction/
 * MessageReactionService.ts and fluxer_gateway/src/fluxer_gateway/guild/dispatch/decorate.gleam at dceea4e2). So the
 * radio reads an option it knows nothing about before clearing it, and reads a pick again when one of its own removals
 * may have taken it. Events of one reaction arrive in the order Fluxer stored the changes
 */
export function radioMachine<E, EC, R>(input: {
    readonly driver: RadioDriver<E, EC, R>
    readonly filter: ReactionFilter
    readonly echoes: EchoSuppressor
    readonly echoKeyOf: (reaction: MessageReaction, emoji: ReactionEmojiInput) => string | undefined
    readonly choices: readonly ReactionRadioSelection[]
}): RadioMachine<E, EC, R> {
    const { driver, filter, echoes, echoKeyOf, choices } = input
    const users = new Map<string, RadioUser>()
    /** Counts everything the radio learns or sends, so any two of them have an order */
    let clock = 0

    const userKeyOf = (reaction: MessageReaction) => `${reaction.channelId}:${reaction.id}:${reaction.userId}`

    /** The user's state, kept for the most recently active users and always while a call for the user runs */
    const track = (reaction: MessageReaction): RadioUser => {
        const key = userKeyOf(reaction)
        const user = users.get(key) ?? { reactions: new Map(), told: new Map(), known: false, tail: undefined }
        users.delete(key)
        users.set(key, user)
        if (users.size > maxTrackedUsers)
            for (const [oldest, candidate] of users) {
                if (candidate.tail !== undefined || candidate === user) continue
                users.delete(oldest)
                break
            }
        return user
    }

    const entryOf = (user: RadioUser, option: string, emoji: ReactionEmojiInput): TrackedReaction => {
        const key = exactKey(emoji)
        const known = user.reactions.get(key)
        if (known !== undefined) return known
        const entry: TrackedReaction = {
            emoji,
            option,
            present: undefined,
            added: 0,
            removed: 0,
            addReceipt: 0,
            removeReceipt: 0,
            cleared: 0,
            clearing: false,
            guessed: false,
            open: false,
            reopened: false,
            doubtful: false,
            expected: 0,
            received: 0,
            consumed: 0,
        }
        user.reactions.set(key, entry)
        return entry
    }

    /** Every reaction of one option the user has or may have */
    const reactionsOf = (user: RadioUser, choice: ReactionRadioSelection): readonly TrackedReaction[] => {
        for (const emoji of possibleSpellings(choice.emoji)) entryOf(user, choice.key, emoji)
        return [...user.reactions.values()].filter((entry) => entry.option === choice.key)
    }

    const choiceOf = (reaction: MessageReaction) =>
        Effect.suspend((): Effect.Effect<ReactionRadioSelection | undefined, EC, R> => {
            if (!passes(filter, reaction)) return Effect.succeed(undefined)
            return Effect.map(driver.self, (self) =>
                self !== undefined && reaction.userId === self
                    ? undefined
                    : choices.find((choice) => reactions.matches(choice.emoji, reaction.emoji)),
            )
        })

    /** Run work after everything already queued for the user. The place in the queue is taken when this starts */
    const inTurn = <A, E2, R2>(user: RadioUser, work: Effect.Effect<A, E2, R2>): Effect.Effect<A, E2, R2> =>
        Effect.uninterruptibleMask((restore) =>
            Effect.suspend(() => {
                const previous = user.tail
                let release!: () => void
                const gate = new Promise<void>((resolve) => {
                    release = resolve
                })
                const tail = previous === undefined ? gate : previous.then(() => gate)
                user.tail = tail
                // Waiting on a promise keeps each call in its own async context, which a default-API callback can read
                const turn =
                    previous === undefined
                        ? work
                        : Effect.andThen(
                              Effect.promise(() => previous),
                              work,
                          )
                return Effect.ensuring(
                    restore(turn),
                    Effect.sync(() => {
                        release()
                        if (user.tail === tail) user.tail = undefined
                    }),
                )
            }),
        )

    /** Tell the application about every choice it acted on that is gone and that no newer choice replaced */
    const settle = (user: RadioUser, reaction: MessageReaction) =>
        Effect.gen(function* () {
            for (const [option, selection] of user.told) {
                const spellings = reactionsOf(user, selection)
                for (const spelling of spellings)
                    if (spelling.present === undefined && !spellings.some((entry) => entry.present === true))
                        yield* look(reaction, spelling)
                if (spellings.some((entry) => entry.present === true)) continue
                user.told.delete(option)
                if (driver.onDeselect !== undefined) yield* driver.onDeselect(reaction, selection, "removed")
            }
        })

    /** Read whether a reaction is on the message. Undefined without an answer, or when an event arrived meanwhile and wins */
    const look = (reaction: MessageReaction, entry: TrackedReaction) =>
        Effect.gen(function* () {
            if (driver.has === undefined) return undefined
            const { added, removed } = entry
            const read = yield* driver.has(reaction, entry.emoji)
            // allow-silent: Without an answer the radio clears the option or trusts the pick, as it does without a reader,
            // and a removal that fails for the same reason is reported
            if (Result.isFailure(read) || entry.added !== added || entry.removed !== removed) return undefined
            entry.present = read.success
            if (!read.success) entry.removed = ++clock
            return read.success
        })

    /** Remove one reaction of the user. A failure is reported and returned */
    const clear = (reaction: MessageReaction, entry: TrackedReaction) =>
        Effect.gen(function* () {
            const { cleared } = entry
            const sent = ++clock
            entry.cleared = sent
            entry.clearing = true
            entry.guessed = entry.present === undefined
            const echoKey = echoKeyOf(reaction, entry.emoji)
            if (echoKey !== undefined) entry.expected++
            const { result, applied, revoked } = yield* removeWithEcho({
                driver,
                echoes,
                echoKey,
                reaction,
                emoji: entry.emoji,
            }).pipe(Effect.ensuring(Effect.sync(() => void (entry.clearing = false))))
            if (revoked) entry.expected--
            if (!applied) entry.cleared = cleared
            if (Result.isSuccess(result)) {
                // An addition that arrived meanwhile may have come after the removal, so its own turn reads it
                if (entry.added < sent) {
                    entry.present = false
                    entry.removed = Math.max(entry.removed, sent)
                }
            } else if (driver.onRemoveError !== undefined)
                yield* driver.onRemoveError(result.failure, reaction, entry.emoji)
            return result
        })

    const learnAdd = (reaction: MessageReaction, receipt?: number) =>
        Effect.map(choiceOf(reaction), (choice): RadioPick | undefined => {
            if (choice === undefined) return undefined
            const user = track(reaction)
            const entry = entryOf(user, choice.key, eventEmoji(reaction.emoji))
            entry.added = ++clock
            // Its own removal was learned first
            const over = receipt !== undefined && receipt < entry.removeReceipt
            entry.addReceipt = receipt ?? 0
            entry.present = !over
            entry.reopened = entry.open
            entry.open = !over
            if (over) entry.removed = ++clock
            // The events of removals that took an earlier reaction came before this one, so an echo still expected now
            // belongs to a removal that found nothing or that takes this pick. Neither may hide the pick's own removal
            const seen = Math.max(entry.received, entry.consumed)
            const echoKey = echoKeyOf(reaction, entry.emoji)
            if (entry.expected > seen || entry.clearing) entry.doubtful = true
            if (echoKey !== undefined) for (let left = entry.expected - seen; left > 0; left--) echoes.consume(echoKey)
            entry.expected = 0
            entry.received -= seen
            entry.consumed -= seen
            return { reaction, choice, user, entry, arrival: entry.added }
        })

    const learnRemove = (reaction: MessageReaction, receipt?: number) =>
        Effect.map(choiceOf(reaction), (choice): RadioUser | undefined => {
            if (choice === undefined) return undefined
            const user = track(reaction)
            const entry = entryOf(user, choice.key, eventEmoji(reaction.emoji))
            // The user added the reaction again after this removal, and that was learned first. The echoes expected now
            // were registered after that addition, so they belong to later removals
            const late = receipt !== undefined && receipt < entry.addReceipt
            const ours = !late && entry.expected > entry.received
            if (!(late ? entry.reopened : entry.open)) {
                entry.doubtful = true
                // The application may have acted on a choice from before this process, and nothing else would end it
                if (!user.known && (!ours || entry.guessed)) user.told.set(choice.key, choice)
            }
            entry.removeReceipt = Math.max(entry.removeReceipt, receipt ?? 0)
            if (!late || entry.received < 0) entry.received++
            if (late) entry.reopened = false
            else {
                entry.open = false
                entry.present = false
                entry.removed = ++clock
            }
            return user
        })

    const pick = (learned: RadioPick | undefined): Effect.Effect<ReactionRadioOutcome<E>, EC, R> => {
        if (learned === undefined)
            return Effect.succeed(
                Object.freeze({
                    handled: false,
                    accepted: false,
                    removedKeys: Object.freeze([]),
                    removeErrors: Object.freeze([]),
                }),
            )
        const { reaction, choice, user, entry, arrival } = learned
        const removedKeys: string[] = []
        const removeErrors: E[] = []
        const outcome = (
            accepted: boolean,
            skipped?: NonNullable<ReactionRadioOutcome["skipped"]>,
        ): ReactionRadioOutcome<E> =>
            Object.freeze({
                handled: true,
                accepted,
                selectedKey: choice.key,
                selectedValue: choice.value,
                ...(skipped === undefined ? {} : { skipped }),
                removedKeys: Object.freeze(removedKeys),
                removeErrors: Object.freeze(removeErrors),
            })
        const gone = () => entry.removed > arrival
        /** End a pick whose reaction is gone, leaving the earlier choice alone */
        const skip = Effect.gen(function* () {
            const lost =
                entry.cleared > 0 &&
                arrival > entry.cleared &&
                !reactionsOf(user, choice).some((other) => other.present === true)
            // The user may have picked the choice that still counted once more. It then ends as that choice, not as a new pick
            const counted = user.told.has(choice.key)
            yield* settle(user, reaction)
            if (lost && !counted && driver.onDeselect !== undefined) yield* driver.onDeselect(reaction, choice, "lost")
            return outcome(false, lost ? "lost" : "withdrawn")
        })
        const deny = Effect.gen(function* () {
            if (gone()) return yield* skip
            const removed = yield* clear(reaction, entry)
            if (Result.isFailure(removed)) removeErrors.push(removed.failure)
            else removedKeys.push(choice.key)
            yield* settle(user, reaction)
            return outcome(false)
        })
        /** Whether the user added this reaction after the current pick, so its own turn clears this one instead */
        const newer = (other: TrackedReaction) => other.added > arrival

        const turn = Effect.gen(function* () {
            if (!gone() && entry.doubtful && (yield* look(reaction, entry)) === true) {
                entry.cleared = 0
                entry.doubtful = false
            }
            if (gone()) return yield* skip

            if (driver.canSelect !== undefined) {
                const allowed = yield* Effect.exit(driver.canSelect(reaction, choice))
                // An undecided selection is not accepted, so it must not stay next to the current one
                if (Exit.isFailure(allowed)) return yield* failAfter(allowed.cause, deny)
                if (!allowed.value) return yield* deny
            }

            for (const other of choices) {
                if (other.key === choice.key) continue
                let cleared = 0
                let failed = false
                for (const candidate of reactionsOf(user, other)) {
                    if (candidate.present === undefined) {
                        const there = yield* look(reaction, candidate)
                        // A reaction from before this process is a choice the application may know
                        if (there === true && !user.known) user.told.set(other.key, other)
                    }
                    if (candidate.present === false || newer(candidate)) continue
                    if (gone()) return yield* skip
                    const removed = yield* clear(reaction, candidate)
                    if (Result.isSuccess(removed)) cleared++
                    else {
                        failed = true
                        removeErrors.push(removed.failure)
                    }
                }
                if (cleared > 0 && !failed) removedKeys.push(other.key)
            }
            if (gone()) return yield* skip

            entry.cleared = 0
            entry.doubtful = false
            // Without a reader, removing the option's other spelling later would only be a guess that leaves an echo behind
            if (driver.has === undefined) for (const spelling of reactionsOf(user, choice)) spelling.present ??= false
            user.told.clear()
            user.told.set(choice.key, choice)
            user.known = true
            if (driver.onSelect !== undefined) yield* driver.onSelect(reaction, choice)
            return outcome(true)
        })
        return inTurn(user, turn)
    }

    return {
        learnAdd,
        pick,
        learnRemove,
        removal: (user, reaction) =>
            user === undefined || driver.onDeselect === undefined ? Effect.void : inTurn(user, settle(user, reaction)),
        isSelfEcho: (reaction) => {
            const emoji = eventEmoji(reaction.emoji)
            const echoKey = echoKeyOf(reaction, emoji)
            if (echoKey === undefined || !echoes.consume(echoKey)) return false
            const entry = users.get(userKeyOf(reaction))?.reactions.get(exactKey(emoji))
            if (entry !== undefined) entry.consumed++
            return true
        },
    }
}
