/// <reference lib="esnext.disposable" preserve="true" />
/**
 * Idempotent reaction synchronization, panel lookup and management, reaction action bars, exclusive reaction
 * radios and TTL or reference-counted self-echo suppression.
 * Import from `@neontechspace/fluxerly/panels` to keep persistent control messages and reaction controls in sync
 *
 * @packageDocumentation
 */
// Invariant: Panels never blindly duplicate messages when a write outcome is unknown, and bot-initiated reaction
// removals register expected echoes before calling Fluxer.
// Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
import * as Effect from "effect/Effect"
import { err, errAsync, ok, ResultAsync, type Result } from "neverthrow"
import { EmbedBuilder, MessageBuilder } from "#sdk/builders"
import type { OperationSignal, RequestOptions } from "#sdk/client"
import type { Embed, EmbedInput } from "#sdk/embeds"
import { errors } from "#sdk/error-tools"
import { ApplicationError, CancelledError, ClientClosedError, ConfigurationError, SdkDefect } from "#sdk/errors"
import { fromExit } from "#sdk/internal/binding/execute"
import { inputId, integerInRange, record } from "#sdk/internal/decode/primitives"
import { parseEmbedColor } from "#sdk/internal/embed-input"
import { keepConvertedFailures, mapFailureCause } from "#sdk/internal/effect-failures"
import { resolveOutcome } from "#sdk/internal/resolve-outcome"
import { Singleflight } from "#sdk/internal/singleflight"
import { normalizeText } from "#sdk/internal/text-normalize"
import {
    MessageFlags,
    AllowedMentions,
    type EditMessageInput,
    type Message,
    type MessageCore,
    type MessageHistoryQuery,
    type MessageInput,
    type MessageReactionEmoji,
    type MessageReactionSummary,
    type MessageReference,
} from "#sdk/messages"
import {
    reactions,
    type MessageReaction,
    type MessageReactionBatch,
    type ReactionEmoji,
    type ReactionEmojiInput,
    type ReactionRequestOptions,
    type ReactionTarget,
} from "#sdk/reactions"
import type { SelfUser } from "#sdk/users"

const defaultEchoTtlMs = 10_000
const defaultEchoMaxEntries = 1_024
const maxEchoTokensPerKey = 1_000_000
const maxEchoBucketsPerKey = 256
const maxEchoTotalTokensCeiling = 10_000_000
const maxRadioTrackedSelections = 4_096
const defaultHistoryLimit = 25
/** The flags a message edit can set, which it replaces together */
const editableFlags = MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications

/**
 * Async call return accepted from a Fluxerly default client or a plain structural adapter.
 * A client call rejected with `SdkDefect` rejects the operation even with `continueOnError` enabled.
 * The application loader for {@link createPanelIndex} reports rejections as `ApplicationError`
 *
 * @category Messages
 */
export type PanelAsyncOutcome<T, E = unknown> =
    ResultAsync<T, E> | PromiseLike<Result<T, E>> | Result<T, E> | PromiseLike<T> | T

/**
 * One panel in a community's list. The message ID is `id`, as on a reaction event
 *
 * @category Messages
 */
export interface PanelIndexEntry<T> extends MessageReference {
    /** Optional community ID, which must match the index when supplied */
    readonly guildId?: string
    /** Application value retained by reference and returned on a match */
    readonly value: T
}

/**
 * Options for {@link createPanelIndex}
 *
 * @category Options
 */
export interface PanelIndexOptions<T> {
    /** Decimal ID of the community whose panel messages this index tracks */
    readonly guildId: string
    /**
     * Read the complete list for the supplied community, including all pages. An empty list confirms no panels.
     * The last entry for a repeated address wins. Throw, reject or return a failure if any page fails
     */
    readonly load: (
        guildId: string,
    ) => PanelAsyncOutcome<readonly PanelIndexEntry<T>[]> | Effect.Effect<readonly PanelIndexEntry<T>[], unknown>
    /** Lifetime of a loaded list or remembered panel in milliseconds, integer from 1 through 2,147,483,647, default 600,000 */
    readonly ttlMs?: number
    /** Maximum panels per list and in memory, positive safe integer, default 4,096. Larger lists fail as a whole */
    readonly maxEntries?: number
    /** Clock returning milliseconds, defaulting to performance.now */
    readonly now?: () => number
}

/**
 * A bounded, in-memory index for one community. Storage and updates to it belong to the application
 *
 * @category Messages
 */
export interface PanelIndex<T> {
    /**
     * Return the value for a matching community, channel and message ID, or undefined on a miss.
     * Missing or foreign community IDs never trigger a read. Invalid channel or message IDs fail with ConfigurationError.
     * A remembered match needs no read. Otherwise the first lookup loads the entire list, then even misses stay
     * local until expiry or a full reset. A lookup waiting on a superseded read checks only the current entries
     */
    lookup(reaction: ReactionTarget): ResultAsync<T | undefined, ApplicationError | ConfigurationError | CancelledError>
    /** Lazy Effect counterpart of lookup, sharing the same list and in-progress read */
    lookupEffect(reaction: ReactionTarget): Effect.Effect<T | undefined, ApplicationError | ConfigurationError>
    /**
     * Insert or replace one panel after saving it, without extending the lifetime of other entries or misses.
     * Invalid addresses and additions beyond capacity throw ConfigurationError without evicting a live panel
     */
    remember(entry: PanelIndexEntry<T>): void
    /**
     * Remove one address after deletion, keeping a current list complete. Omit the address to discard the entire
     * list and load again on the next lookup. Invalid or foreign addresses throw ConfigurationError
     */
    forget(message?: ReactionTarget): void
    /**
     * Load a fresh list even before expiry. Concurrent reads share one load. Returns true when installed or false
     * when a concurrent remember or forget superseded the read. A failed read leaves the previous expiry intact
     */
    refresh(): ResultAsync<boolean, ApplicationError | ConfigurationError | CancelledError>
    /** Lazy Effect counterpart of refresh. Interrupting one waiter leaves the read running for other waiters */
    refreshEffect(): Effect.Effect<boolean, ApplicationError | ConfigurationError>
}

/**
 * Options for {@link createEchoSuppressor}
 *
 * @category Options
 */
export interface EchoSuppressorOptions {
    /** Time to live in milliseconds for each expected echo entry, integer from 1 through 2,147,483,647, default 10,000 */
    readonly ttlMs?: number
    /** Maximum distinct keys retained at once before evicting the oldest key, positive integer, default 1,024 */
    readonly maxEntries?: number
    /** Clock function returning milliseconds, defaulting to performance.now */
    readonly now?: () => number
}

/**
 * Bounded, TTL-expiring, reference-counted suppressor for bot-initiated gateway echoes such as reaction removals or
 * channel edits
 *
 * @category Messages
 */
export interface EchoSuppressor {
    /** Record one or more expected self-initiated echoes for key before performing the remote mutation */
    expect(key: string, count?: number): void
    /**
     * Consume one unexpired expected echo for key.
     * Returns true when an expected self-echo was matched and decremented, or false otherwise
     */
    consume(key: string): boolean
    /** Count unexpired expected echoes currently queued for key without consuming any */
    peek(key: string): number
    /** Count distinct keys that still hold at least one unexpired expected echo */
    size(): number
    /** Clear all tracked echo expectations immediately */
    clear(): void
}

/**
 * Minimal structural client accepted by {@link syncReactions}, satisfied by Fluxerly's default Client and lightweight
 * adapters
 *
 * @category Messages
 */
export interface ReactionSyncClient<E = unknown> {
    /** Message reaction operations */
    readonly messages: {
        /** Optional message reader used to inspect existing bot reactions when `options.existing` is omitted */
        fetch?(
            message: MessageReference,
            options?: RequestOptions & { readonly signal?: OperationSignal },
        ): PanelAsyncOutcome<Pick<Message, "id" | "channelId" | "reactions">, E>
        /** Add the bot's own reaction to a message */
        addReaction(
            message: MessageReference,
            emoji: ReactionEmojiInput,
            options?: ReactionRequestOptions & { readonly signal?: OperationSignal },
        ): PanelAsyncOutcome<void, E>
        /** Optional own-reaction remover used when `options.removeStale` is true */
        removeReaction?(
            message: MessageReference,
            emoji: ReactionEmojiInput,
            options?: ReactionRequestOptions & { readonly signal?: OperationSignal },
        ): PanelAsyncOutcome<void, E>
    }
    /** Optional user cache reader used to resolve the bot's own user ID for echo suppression */
    readonly users?: {
        /** Return the bot's READY account snapshot when available */
        getSelf?(): Pick<SelfUser, "id"> | undefined
    }
}

/**
 * Minimal structural Effect client accepted by {@link syncReactionsEffect}, satisfied by Fluxerly's Effect Client
 *
 * @category Messages
 */
export interface ReactionSyncEffectClient<E = unknown> {
    /** Message reaction operations */
    readonly messages: {
        /** Optional message reader used to inspect existing bot reactions when `options.existing` is omitted */
        fetch?(
            message: MessageReference,
            options?: RequestOptions,
        ): Effect.Effect<Pick<Message, "id" | "channelId" | "reactions">, E>
        /** Add the bot's own reaction to a message */
        addReaction(
            message: MessageReference,
            emoji: ReactionEmojiInput,
            options?: ReactionRequestOptions,
        ): Effect.Effect<void, E>
        /** Optional own-reaction remover used when `options.removeStale` is true */
        removeReaction?(
            message: MessageReference,
            emoji: ReactionEmojiInput,
            options?: ReactionRequestOptions,
        ): Effect.Effect<void, E>
    }
    /** Optional user cache reader used to resolve the bot's own user ID for echo suppression */
    readonly users?: {
        /** Return the bot's READY account snapshot when available */
        getSelf?(): Effect.Effect<Pick<SelfUser, "id"> | undefined>
    }
}

/**
 * Options for {@link syncReactions} and {@link syncReactionsEffect}
 *
 * @category Options
 */
export interface SyncReactionsOptions extends ReactionRequestOptions {
    /**
     * Existing reaction summaries from a message snapshot to avoid an extra `messages.fetch` read.
     * Omit to fetch the message when `client.messages.fetch` is available
     */
    readonly existing?: readonly MessageReactionSummary[] | null
    /** Remove bot-owned reactions (`me === true`) not present in the desired emoji list. Defaults to false */
    readonly removeStale?: boolean
    /** Optional self-echo suppressor notified before adding or removing bot reactions */
    readonly echoSuppressor?: EchoSuppressor
    /** Optional decimal bot user ID used for echo-suppressor keys when `users.getSelf()` is unavailable */
    readonly botUserId?: string
    /** Continue synchronizing remaining emojis after a per-emoji add or remove failure and report each failure in `result.failed`. Defaults to false */
    readonly continueOnError?: boolean
    /** Optional cancellation signal for default-API calls */
    readonly signal?: OperationSignal
}

/**
 * One per-emoji failure recorded by {@link syncReactions} or {@link syncReactionsEffect} when `continueOnError` is true
 *
 * @category Messages
 */
export interface SyncReactionFailure<E = unknown> {
    /** Canonical reaction key whose operation failed */
    readonly key: string
    /** Whether the failed operation tried to add a desired reaction or remove a stale bot reaction */
    readonly action: "add" | "remove"
    /** Operation failure returned by the client */
    readonly error: E
}

/**
 * Frozen summary returned by {@link syncReactions} and {@link syncReactionsEffect}
 *
 * @category Messages
 */
export interface SyncReactionsResult<E = unknown> {
    /** Canonical reaction keys added during this call in order */
    readonly added: readonly string[]
    /** Canonical reaction keys removed during this call when `removeStale` was enabled */
    readonly removed: readonly string[]
    /** Canonical reaction keys already present on the message for the bot */
    readonly existing: readonly string[]
    /** Frozen list of per-emoji failures in attempt order when `continueOnError` is true, omitted otherwise */
    readonly failed?: readonly SyncReactionFailure<E>[]
}

/**
 * Message payload accepted by {@link syncPanel} for both sending a new panel and editing an existing panel.
 * An edit clears whichever of text and embeds is left out while the other is supplied, so nothing from an earlier shape
 * of the panel stays. Files and omitted flags stay as they are
 *
 * @category Messages
 */
export type PanelMessageInput =
    | string
    | MessageBuilder<true>
    | {
          /** Panel text content, or null to clear text when embeds are supplied */
          readonly content?: string | null
          /** Panel embeds in display order, as plain EmbedInput objects or EmbedBuilder instances */
          readonly embeds?: readonly (EmbedInput | EmbedBuilder)[]
          /** Mentions allowed to notify, defaulting to none */
          readonly allowedMentions?: AllowedMentions
          /** Writable message flags such as MessageFlags.SuppressEmbeds. Omit to keep an existing panel's flags, or pass 0 to clear them */
          readonly flags?: number
      }

/**
 * Minimal structural client accepted by {@link syncPanel}, satisfied by Fluxerly's default Client and lightweight
 * adapters
 *
 * @category Messages
 */
export interface PanelClient<
    M extends MessageCore = Message,
    EMessage = unknown,
    ESend = EMessage,
> extends ReactionSyncClient<EMessage> {
    /** Message send, edit, history and reaction operations */
    readonly messages: ReactionSyncClient<EMessage>["messages"] & {
        /** Post a new panel message in a channel */
        send(
            channelId: string,
            input: MessageInput | MessageBuilder<true> | string,
            options?: RequestOptions & { readonly signal?: OperationSignal },
        ): PanelAsyncOutcome<M, ESend>
        /** Edit an existing panel message in place */
        edit(
            message: MessageReference,
            input: EditMessageInput | string,
            options?: RequestOptions & { readonly signal?: OperationSignal },
        ): PanelAsyncOutcome<M, EMessage>
        /** Optional channel history reader used by `matchUncertain` recovery and `adoptExisting` */
        fetchHistory?(
            channelId: string,
            query?: MessageHistoryQuery,
            options?: RequestOptions & { readonly signal?: OperationSignal },
        ): PanelAsyncOutcome<readonly M[], EMessage>
    }
}

/**
 * Minimal structural Effect client accepted by {@link syncPanelEffect}, satisfied by Fluxerly's Effect Client
 *
 * @category Messages
 */
export interface PanelEffectClient<
    M extends MessageCore = Message,
    EMessage = unknown,
    ESend = EMessage,
> extends ReactionSyncEffectClient<EMessage> {
    /** Message send, edit, history and reaction operations */
    readonly messages: ReactionSyncEffectClient<EMessage>["messages"] & {
        /** Post a new panel message in a channel */
        send(
            channelId: string,
            input: MessageInput | MessageBuilder<true> | string,
            options?: RequestOptions,
        ): Effect.Effect<M, ESend>
        /** Edit an existing panel message in place */
        edit(
            message: MessageReference,
            input: EditMessageInput | string,
            options?: RequestOptions,
        ): Effect.Effect<M, EMessage>
        /** Optional channel history reader used by `matchUncertain` recovery and `adoptExisting` */
        fetchHistory?(
            channelId: string,
            query?: MessageHistoryQuery,
            options?: RequestOptions,
        ): Effect.Effect<readonly M[], EMessage>
    }
}

/**
 * Options for {@link syncPanel} and {@link syncPanelEffect}
 *
 * @category Options
 */
export interface SyncPanelOptions<M extends MessageCore = Message> extends RequestOptions {
    /** Decimal channel ID hosting the panel message */
    readonly channelId: string
    /** Load the previously saved panel message ID, returning null or undefined when none is stored */
    readonly loadMessageId: () => PromiseLike<string | null | undefined> | string | null | undefined
    /** Persist the panel message ID after creating, re-posting or recovering a panel message */
    readonly saveMessageId: (messageId: string) => PromiseLike<void> | void
    /** Desired text, embeds and delivery flags for the panel message */
    readonly desired: PanelMessageInput
    /** Optional reactions synchronized on the panel message after writing it */
    readonly reactions?: readonly ReactionEmojiInput[]
    /** Remove stale bot-owned reactions not listed in `reactions`. Defaults to false */
    readonly removeStaleReactions?: boolean
    /**
     * Optional predicate used to find an existing panel message in recent channel history after an uncertain write
     * outcome (`errors.outcome(err) === "unknown"`), avoiding duplicate posts. When comparing recovered embeds,
     * decimal color strings match their numeric values and an omitted color matches Fluxer's default of zero
     */
    readonly matchUncertain?: (message: M) => boolean
    /**
     * When true and `loadMessageId` returns null or undefined, inspect recent channel history with `matchUncertain`
     * before sending so a lost local record adopts and edits an existing panel instead of posting a duplicate.
     * Defaults to false
     */
    readonly adoptExisting?: boolean
    /** Number of recent messages fetched when sweeping history with `matchUncertain`, integer 1 through 100, default 25 */
    readonly historyLimit?: number
    /** Optional self-echo suppressor forwarded to reaction synchronization */
    readonly echoSuppressor?: EchoSuppressor
    /** Optional decimal bot user ID used for echo-suppressor keys */
    readonly botUserId?: string
    /** Optional cancellation signal for default-API calls */
    readonly signal?: OperationSignal
}

/**
 * Frozen summary returned by {@link syncPanel} and {@link syncPanelEffect}
 *
 * @category Messages
 */
export interface SyncPanelResult<M extends MessageCore = Message> {
    /** Whether the panel was edited in place, created fresh, re-posted after confirmed 404 or recovered from history */
    readonly action: "edited" | "created" | "reposted" | "recovered"
    /** Frozen panel message snapshot */
    readonly message: M
    /** Reaction synchronization summary when `options.reactions` was supplied */
    readonly reactions?: SyncReactionsResult
}

/**
 * Minimal client interface required by {@link createReactionActionBar} and {@link createReactionRadio} to remove user
 * reactions
 *
 * @category Messages
 */
export interface ReactionModerationClient<E = unknown> {
    /** Reaction removal operations */
    readonly messages: {
        /** Remove one user's reaction for one emoji */
        removeUserReaction(
            message: MessageReference,
            emoji: ReactionEmojiInput,
            userId: string,
            options?: ReactionRequestOptions & { readonly signal?: OperationSignal },
        ): PanelAsyncOutcome<void, E>
    }
    /** Optional user cache reader used to ignore the bot's own reactions */
    readonly users?: {
        /** Return the bot's READY account snapshot when available */
        getSelf?(): Pick<SelfUser, "id"> | undefined
    }
}

/**
 * Minimal event-subscription handle returned by `client.on`
 *
 * @category Events and collectors
 */
export interface ReactionSubscriptionHandle {
    /** Stop receiving events on this subscription */
    close(): void
    /** Optional async disposal hook matching Fluxerly Subscription */
    [Symbol.asyncDispose]?(): Promise<void>
}

/**
 * Minimal event client accepted by `attach` on {@link ReactionActionBar} and {@link ReactionRadio}
 *
 * @category Events and collectors
 */
export interface ReactionEventClient {
    /** Subscribe to single reaction additions */
    on(event: "messageReactionAdd", handler: (reaction: MessageReaction) => unknown): ReactionSubscriptionHandle
    /** Subscribe to batched reaction additions */
    on(event: "messageReactionAddMany", handler: (batch: MessageReactionBatch) => unknown): ReactionSubscriptionHandle
    /** Subscribe to single reaction removals */
    on(event: "messageReactionRemove", handler: (reaction: MessageReaction) => unknown): ReactionSubscriptionHandle
}

/**
 * Disposable handle returned by `attach` on {@link ReactionActionBar} and {@link ReactionRadio}
 *
 * @category Events and collectors
 */
export interface ReactionControllerHandle extends AsyncDisposable {
    /** Close all reaction subscriptions created by `attach` */
    close(): void
    /** Close all reaction subscriptions and await any async cleanup */
    [Symbol.asyncDispose](): Promise<void>
}

/**
 * One emoji-to-callback binding for {@link createReactionActionBar}
 *
 * @category Messages
 */
export interface ReactionAction {
    /** Emoji that triggers this action, matched with `reactions.matches` */
    readonly emoji: ReactionEmojiInput
    /**
     * Callback invoked when a non-bot user adds a matching reaction. When it throws or rejects, the reaction is still
     * removed, so the user can try again, and `handle` then rejects with the callback's error
     */
    readonly run: (reaction: MessageReaction) => PromiseLike<void> | void
}

/**
 * Options for {@link createReactionActionBar}
 *
 * @category Options
 */
export interface ReactionActionBarOptions<E = unknown> {
    /** Client used to remove acting users' reactions after they click */
    readonly client: ReactionModerationClient<E>
    /** Emoji actions as an array of `{ emoji, run }` entries or a record mapping emoji strings to callbacks */
    readonly actions:
        readonly ReactionAction[] | Readonly<Record<string, (reaction: MessageReaction) => PromiseLike<void> | void>>
    /** Optional decimal channel ID filter */
    readonly channelId?: string
    /** Optional decimal message ID filter */
    readonly messageId?: string
    /** Optional decimal bot user ID whose own reactions are ignored, falling back to `client.users?.getSelf()?.id` */
    readonly botUserId?: string
    /** Optional echo suppressor shared with `messageReactionRemove` listeners */
    readonly echoSuppressor?: EchoSuppressor
    /** Remove the acting user's reaction after running the action, whether or not the action succeeded. Defaults to true */
    readonly removeReaction?: boolean
    /** Optional callback invoked when removing the acting user's reaction fails */
    readonly onRemoveError?: (error: E, reaction: MessageReaction) => void
}

/**
 * Result of handling one reaction event in {@link ReactionActionBar.handle}
 *
 * @category Messages
 */
export interface ReactionActionOutcome<E = unknown> {
    /** Whether the reaction matched this bar and ran its action */
    readonly handled: boolean
    /** Canonical key of the matched emoji when handled */
    readonly matchedKey?: string
    /** Whether the acting user's reaction was removed successfully */
    readonly removed: boolean
    /** Removal error when `removeReaction` failed */
    readonly removeError?: E
}

/**
 * Reaction action bar controller returned by {@link createReactionActionBar}
 *
 * @category Messages
 */
export interface ReactionActionBar<E = unknown> {
    /** Echo suppressor populated before every bot-initiated reaction removal */
    readonly echoSuppressor: EchoSuppressor
    /** Process one `messageReactionAdd` observation, rejecting with the action's error after removing the reaction */
    handle(reaction: MessageReaction): Promise<ReactionActionOutcome<E>>
    /**
     * Process every entry in a `messageReactionAddMany` batch in order. Entries after a failed one still run, and the
     * call then rejects with that error, or with an AggregateError when several failed
     */
    handleBatch(batch: MessageReactionBatch): Promise<readonly ReactionActionOutcome<E>[]>
    /** Return true and consume the echo token when a `messageReactionRemove` event was caused by this action bar */
    isSelfEcho(reaction: MessageReaction): boolean
    /** Subscribe to `messageReactionAdd` and `messageReactionAddMany` on a default Client or compatible event source */
    attach(client?: ReactionEventClient): ReactionControllerHandle
}

/**
 * One selectable choice for {@link createReactionRadio}
 *
 * @category Messages
 */
export interface ReactionRadioOption {
    /** Emoji representing this choice, matched with `reactions.matches` */
    readonly emoji: ReactionEmojiInput
    /** Optional application value associated with this choice, defaulting to its canonical reaction key */
    readonly value?: string
}

/**
 * Normalized choice descriptor passed to {@link ReactionRadioOptions.canSelect} and
 * {@link ReactionRadioOptions.onSelect}
 *
 * @category Messages
 */
export interface ReactionRadioSelection {
    /** Canonical key of the selected emoji */
    readonly key: string
    /** Application value for the selected option */
    readonly value: string
    /** Normalized emoji input for the selected option */
    readonly emoji: ReactionEmojiInput
}

/**
 * Options for {@link createReactionRadio}
 *
 * @category Options
 */
export interface ReactionRadioOptions<E = unknown> {
    /** Client used to remove conflicting or rejected user reactions */
    readonly client: ReactionModerationClient<E>
    /** At least two distinct emoji choices representing mutually exclusive options */
    readonly options: readonly (ReactionEmojiInput | ReactionRadioOption)[]
    /** Optional decimal channel ID filter */
    readonly channelId?: string
    /** Optional decimal message ID filter */
    readonly messageId?: string
    /** Optional decimal bot user ID whose own reactions are ignored, falling back to `client.users?.getSelf()?.id` */
    readonly botUserId?: string
    /** Optional echo suppressor shared with `messageReactionRemove` listeners */
    readonly echoSuppressor?: EchoSuppressor
    /**
     * Optional guard evaluated before accepting a user's selection.
     * Returning false removes the user's newly added reaction with echo suppression and leaves existing choices intact.
     * A throw or rejection does the same, and `handle` then rejects with that error
     */
    readonly canSelect?: (
        reaction: MessageReaction,
        selection: ReactionRadioSelection,
    ) => PromiseLike<boolean> | boolean
    /** Optional callback invoked after an accepted selection clears conflicting reactions */
    readonly onSelect?: (reaction: MessageReaction, selection: ReactionRadioSelection) => PromiseLike<void> | void
    /** Optional callback invoked when removing a reaction fails */
    readonly onRemoveError?: (error: E, reaction: MessageReaction, emoji: ReactionEmojiInput) => void
}

/**
 * Result of handling one reaction addition in {@link ReactionRadio.handle}
 *
 * @category Messages
 */
export interface ReactionRadioOutcome<E = unknown> {
    /** Whether the reaction matched one of this radio's options */
    readonly handled: boolean
    /** Whether `canSelect` accepted the selection */
    readonly accepted: boolean
    /** Canonical key of the matched option when handled */
    readonly selectedKey?: string
    /** Application value of the matched option when handled */
    readonly selectedValue?: string
    /** Canonical keys of reactions removed successfully (conflicting options when accepted, or the new reaction when denied) */
    readonly removedKeys: readonly string[]
    /** Errors reported by `removeUserReaction` calls, if any */
    readonly removeErrors: readonly E[]
}

/**
 * Exclusive-choice reaction radio controller returned by {@link createReactionRadio}
 *
 * @category Messages
 */
export interface ReactionRadio<E = unknown> {
    /** Echo suppressor populated before every bot-initiated reaction removal */
    readonly echoSuppressor: EchoSuppressor
    /**
     * Process one `messageReactionAdd` observation. For a user whose earlier choices are unknown, such as after a restart,
     * this removes every other option from them, including the spelling without U+FE0F that earlier SDK versions added.
     * An option that the same user adds while this call is still removing others is newer and stays, unless its removal
     * was already on the way to Fluxer. That removal's event then counts as the user's own, so isSelfEcho returns false
     */
    handle(reaction: MessageReaction): Promise<ReactionRadioOutcome<E>>
    /**
     * Process every entry in a `messageReactionAddMany` batch in order. Entries after a failed one still run, and the
     * call then rejects with that error, or with an AggregateError when several failed
     */
    handleBatch(batch: MessageReactionBatch): Promise<readonly ReactionRadioOutcome<E>[]>
    /** Process one `messageReactionRemove` observation to prune tracked user selections */
    handleRemove(reaction: MessageReaction): Promise<void>
    /**
     * Return true and consume the echo token when a `messageReactionRemove` event was caused by this radio.
     * Call it once per event. The removal of an option that the user added after the radio cleared it returns false
     */
    isSelfEcho(reaction: MessageReaction): boolean
    /** Subscribe to `messageReactionAdd`, `messageReactionAddMany` and `messageReactionRemove` on a default Client or compatible event source */
    attach(client?: ReactionEventClient): ReactionControllerHandle
}

/**
 * Build a canonical echo-suppressor key for one user's reaction on one message, or undefined when the emoji or an ID
 * is invalid
 *
 * @category Messages
 */
export function reactionEchoKey(
    channelId: string,
    messageId: string,
    userId: string,
    emoji: ReactionEmojiInput,
): string | undefined {
    const cleanChannelId = inputId(channelId)
    const cleanMessageId = inputId(messageId)
    const cleanUserId = inputId(userId)
    const emojiKey = reactions.key(emoji)
    if (
        cleanChannelId === undefined ||
        cleanMessageId === undefined ||
        cleanUserId === undefined ||
        emojiKey === undefined
    )
        return undefined
    return `${cleanChannelId}:${cleanMessageId}:${cleanUserId}:${emojiKey}`
}

function createMonotonicClock(readRaw: () => number): () => number {
    let initialized = false
    let lastRaw = 0
    let current = 0
    return () => {
        const raw = readRaw()
        if (typeof raw !== "number" || !Number.isFinite(raw)) return current
        if (!initialized) {
            initialized = true
            lastRaw = raw
            current = raw
            return current
        }
        if (raw >= lastRaw) current += raw - lastRaw
        lastRaw = raw
        return current
    }
}

function panelIndexResult<A>(
    work: Effect.Effect<A, ApplicationError | ConfigurationError>,
): ResultAsync<A, ApplicationError | ConfigurationError | CancelledError> {
    return new ResultAsync(
        Effect.runPromiseExit(Effect.result(work)).then((exit) => {
            const result = fromExit(exit, "fetch")
            if (result.isErr()) return err(result.error)
            return result.value._tag === "Failure" ? err(result.value.failure) : ok(result.value.success)
        }),
    )
}

/**
 * Create one reaction index per community and panel list. No timers, subscriptions or reads start on creation.
 * Invalid options throw ConfigurationError. Loader throws, rejections and returned failures become ApplicationError.
 * Invalid or oversized lists fail with ConfigurationError. A later lookup retries when no current list covers it.
 * The default methods start immediately, report interruption as CancelledError and reject with SdkDefect on defects.
 * Effect methods start when run and preserve interruption and defects. A superseded load can finish but cannot
 * restore a forgotten panel or replace a new one
 *
 * @example
 * ```ts
 * import { createPanelIndex } from "@neontechspace/fluxerly/panels"
 *
 * const panels = createPanelIndex<number>({
 *     guildId: "100",
 *     load: async () => [{ channelId: "200", id: "300", value: 42 }],
 * })
 * const reaction = { guildId: "100", channelId: "200", id: "300" }
 * const panel = await panels.lookup(reaction)
 * if (panel.isOk()) console.log(panel.value) // 42
 * ```
 *
 * @category Messages
 */
export function createPanelIndex<T>(options: PanelIndexOptions<T>): PanelIndex<T> {
    if (!record(options)) throw new ConfigurationError("configuration", "Panel index options must be an object")
    const guildId = inputId(options.guildId)
    if (guildId === undefined)
        throw new ConfigurationError("guildId", "Panel index guildId must be a valid decimal string")
    const { load, ttlMs = 600_000, maxEntries = 4_096, now = () => performance.now() } = options
    if (typeof load !== "function") throw new ConfigurationError("configuration", "Panel index load must be a function")
    if (!integerInRange(ttlMs, 1, 2_147_483_647))
        throw new ConfigurationError("timeoutMs", "Panel index ttlMs must be an integer from 1 through 2,147,483,647")
    if (!integerInRange(maxEntries, 1, Number.MAX_SAFE_INTEGER))
        throw new ConfigurationError("maxEntries", "Panel index maxEntries must be a positive safe integer")
    if (typeof now !== "function") throw new ConfigurationError("configuration", "Panel index now must be a function")

    const readNow = createMonotonicClock(now)
    type Entry = { readonly value: T; readonly expiresAt: number }
    let entries = new Map<string, Entry>()
    let completeUntil = -Infinity
    let reads = new Singleflight()
    // Let new callers start a read immediately while earlier waiters finish with the superseded read
    const invalidate = () => {
        if (reads.size > 0) reads = new Singleflight()
    }
    const messageKey = (message: MessageReference) => {
        const channel = inputId(message.channelId)
        const messageId = inputId(message.id)
        if (channel === undefined || messageId === undefined)
            throw new ConfigurationError("message", "Panel channel and message IDs must be valid decimal strings")
        return `${channel}:${messageId}`
    }
    const keyOf = (message: ReactionTarget) => {
        if (!record(message)) throw new ConfigurationError("message", "A panel address must be an object")
        const owner = message.guildId
        if (owner !== undefined && inputId(owner) !== guildId)
            throw new ConfigurationError("guildId", "The panel must belong to the indexed community")
        return messageKey(message)
    }
    const panelValue = (entry: PanelIndexEntry<T>) => {
        if (!("value" in entry)) throw new ConfigurationError("entry", "Each panel must have a value")
        return entry.value
    }
    const capacityError = () => new ConfigurationError("maxEntries", "The panel list exceeds maxEntries")
    const loadError = (error: unknown) => new ApplicationError("createPanelIndex load", error)
    const readList = Effect.gen(function* () {
        const source = yield* Effect.try({ try: () => load(guildId), catch: loadError })
        if (Effect.isEffect(source)) return yield* source.pipe(mapFailureCause(keepConvertedFailures, loadError))
        const result = yield* Effect.tryPromise({ try: () => resolveOutcome(source), catch: loadError })
        if (result.isErr()) return yield* Effect.fail(loadError(result.error))
        return result.value
    })
    const install = (list: readonly PanelIndexEntry<T>[], started: Singleflight) => {
        if (started !== reads) return false
        if (!Array.isArray(list)) throw new ConfigurationError("messages", "The panel loader must return a list")
        const length = list.length
        if (length > maxEntries) throw capacityError()
        const next = new Map<string, Entry>()
        const expiresAt = readNow() + ttlMs
        for (let index = 0; index < length; index++) {
            const entry = list[index]!
            next.set(keyOf(entry), { value: panelValue(entry), expiresAt })
        }
        // Getters on the caller's entries can also publish or forget a panel
        if (started !== reads) return false
        entries = next
        completeUntil = expiresAt
        return true
    }
    const refreshEffect = () =>
        Effect.suspend(() => {
            const started = reads
            return started.run(guildId, () =>
                readList.pipe(
                    Effect.flatMap((list) =>
                        Effect.try({
                            try: () => install(list, started),
                            catch: (error) => (error instanceof ConfigurationError ? error : loadError(error)),
                        }),
                    ),
                ),
            )
        })
    const current = (key: string, time: number) => {
        const entry = entries.get(key)
        return entry && entry.expiresAt > time ? entry : undefined
    }
    const lookupEffect = (reaction: ReactionTarget) =>
        Effect.gen(function* () {
            const key = yield* Effect.try({
                try: () =>
                    record(reaction) && inputId(reaction.guildId) === guildId ? messageKey(reaction) : undefined,
                catch: (error) =>
                    error instanceof ConfigurationError
                        ? error
                        : new ApplicationError("createPanelIndex lookup", error),
            })
            if (key === undefined) return undefined
            const time = readNow()
            const entry = current(key, time)
            if (entry || time < completeUntil) return entry?.value
            yield* refreshEffect()
            return current(key, readNow())?.value
        })
    return Object.freeze({
        lookup: (reaction: ReactionTarget) => panelIndexResult(lookupEffect(reaction)),
        lookupEffect,
        remember(entry: PanelIndexEntry<T>): void {
            const key = keyOf(entry)
            const value = panelValue(entry)
            const time = readNow()
            if (entries.size >= maxEntries && !entries.has(key)) {
                for (const [id, stored] of entries) if (stored.expiresAt <= time) entries.delete(id)
                if (entries.size >= maxEntries) throw capacityError()
            }
            invalidate()
            entries.set(key, { value, expiresAt: time + ttlMs })
        },
        forget(message?: ReactionTarget): void {
            if (message === undefined) {
                entries.clear()
                completeUntil = -Infinity
            } else entries.delete(keyOf(message))
            invalidate()
        },
        refresh: () => panelIndexResult(refreshEffect()),
        refreshEffect,
    })
}

interface EchoBucket {
    readonly expiresAt: number
    count: number
}

interface EchoEntry {
    buckets: EchoBucket[]
    head: number
    total: number
}

function compactEchoEntry(entry: EchoEntry): void {
    if (entry.head > 0 && entry.head * 2 >= entry.buckets.length) {
        entry.buckets = entry.buckets.slice(entry.head)
        entry.head = 0
    }
}

function isPlainObject(value: unknown): boolean {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Create a bounded TTL and reference-counted self-echo suppressor for filtering bot-initiated gateway events such as
 * reaction removals or channel edits
 *
 * @category Messages
 */
export function createEchoSuppressor(options: EchoSuppressorOptions = {}): EchoSuppressor {
    if (!isPlainObject(options))
        throw new ConfigurationError("configuration", "Echo suppressor options must be an object")
    const ttlMs = options.ttlMs ?? defaultEchoTtlMs
    if (!integerInRange(ttlMs, 1, 2_147_483_647))
        throw new ConfigurationError(
            "timeoutMs",
            "Echo suppressor ttlMs must be an integer from 1 through 2,147,483,647",
        )
    const maxEntries = options.maxEntries ?? defaultEchoMaxEntries
    if (!integerInRange(maxEntries, 1, Number.MAX_SAFE_INTEGER))
        throw new ConfigurationError("maxEntries", "Echo suppressor maxEntries must be a positive safe integer")
    if (options.now !== undefined && typeof options.now !== "function")
        throw new ConfigurationError("configuration", "Echo suppressor now option must be a function")
    const rawNow = options.now ?? (() => performance.now())

    const readNow = createMonotonicClock(rawNow)
    const maxTotalTokens = Math.max(maxEchoTokensPerKey, Math.min(maxEntries * 1_024, maxEchoTotalTokensCeiling))
    const entries = new Map<string, EchoEntry>()
    let totalTokens = 0

    const deleteKey = (key: string): void => {
        const entry = entries.get(key)
        if (entry === undefined) return
        totalTokens -= entry.total
        entries.delete(key)
    }

    const pruneKey = (key: string, now: number): EchoEntry | undefined => {
        const entry = entries.get(key)
        if (entry === undefined) return undefined
        let expired = 0
        while (entry.head < entry.buckets.length && entry.buckets[entry.head]!.expiresAt <= now) {
            expired += entry.buckets[entry.head]!.count
            entry.head++
        }
        if (expired > 0) {
            entry.total -= expired
            totalTokens -= expired
        }
        if (entry.head >= entry.buckets.length || entry.total <= 0) {
            entries.delete(key)
            return undefined
        }
        compactEchoEntry(entry)
        return entry
    }

    const pruneAll = (now: number): void => {
        for (const key of entries.keys()) pruneKey(key, now)
    }

    const evictOldestKey = (): boolean => {
        const oldest = entries.keys().next()
        if (oldest.done) return false
        deleteKey(oldest.value)
        return true
    }

    const enforceKeyCaps = (entry: EchoEntry): void => {
        while (entry.buckets.length - entry.head > maxEchoBucketsPerKey) {
            const dropped = entry.buckets[entry.head]!
            entry.head++
            entry.total -= dropped.count
            totalTokens -= dropped.count
        }
        while (entry.total > maxEchoTokensPerKey && entry.head < entry.buckets.length) {
            const excess = entry.total - maxEchoTokensPerKey
            const oldest = entry.buckets[entry.head]!
            if (oldest.count <= excess) {
                entry.total -= oldest.count
                totalTokens -= oldest.count
                entry.head++
            } else {
                oldest.count -= excess
                entry.total -= excess
                totalTokens -= excess
            }
        }
        compactEchoEntry(entry)
    }

    return Object.freeze({
        expect(key: string, count = 1): void {
            if (typeof key !== "string" || key.length === 0)
                throw new ConfigurationError("key", "Echo suppressor key must be a non-empty string")
            if (!integerInRange(count, 1, maxEchoTokensPerKey))
                throw new ConfigurationError("limit", "Echo suppressor count must be a positive integer")
            const now = readNow()
            const expiresAt = now + ttlMs
            let entry = pruneKey(key, now)
            if (entry === undefined) {
                if (entries.size >= maxEntries) {
                    pruneAll(now)
                    while (entries.size >= maxEntries && evictOldestKey()) {
                        // Evicts oldest keys until below capacity
                    }
                }
                entry = { buckets: [], head: 0, total: 0 }
                entries.set(key, entry)
            } else {
                // Refresh insertion order so active keys are retained ahead of older idle keys
                entries.delete(key)
                entries.set(key, entry)
            }
            const last = entry.buckets.length > entry.head ? entry.buckets[entry.buckets.length - 1] : undefined
            if (last !== undefined && last.expiresAt === expiresAt) last.count += count
            else entry.buckets.push({ expiresAt, count })
            entry.total += count
            totalTokens += count
            enforceKeyCaps(entry)
            if (totalTokens > maxTotalTokens) {
                pruneAll(now)
                while (totalTokens > maxTotalTokens && entries.size > 1 && evictOldestKey()) {
                    // Evicts oldest sibling keys until within total token budget
                }
            }
        },
        consume(key: string): boolean {
            if (typeof key !== "string" || key.length === 0) return false
            const entry = pruneKey(key, readNow())
            if (entry === undefined || entry.total <= 0) return false
            const bucket = entry.buckets[entry.head]!
            bucket.count--
            entry.total--
            totalTokens--
            if (bucket.count <= 0) {
                entry.head++
                if (entry.head >= entry.buckets.length || entry.total <= 0) entries.delete(key)
                else compactEchoEntry(entry)
            }
            return true
        },
        peek(key: string): number {
            if (typeof key !== "string" || key.length === 0) return 0
            return pruneKey(key, readNow())?.total ?? 0
        },
        size(): number {
            pruneAll(readNow())
            return entries.size
        },
        clear(): void {
            entries.clear()
            totalTokens = 0
        },
    })
}

interface NormalizedEmojiEntry {
    readonly key: string
    readonly emoji: ReactionEmojiInput
}

function normalizeReactionEntry(input: ReactionEmojiInput): NormalizedEmojiEntry {
    const parsed = reactions.parse(input)
    const key = reactions.key(input)
    if (parsed === undefined || key === undefined)
        throw new ConfigurationError("emoji", "Reaction emoji must be a valid Unicode or custom Fluxer emoji")
    // The key ignores U+FE0F, while the emoji keeps the spelling that a request sends
    if (parsed.kind === "unicode") return { key, emoji: parsed.name }
    return {
        key,
        emoji: Object.freeze({ name: parsed.name, id: parsed.id, animated: parsed.animated }),
    }
}

function normalizeSummaryEmoji(emoji: MessageReactionEmoji): ReactionEmoji {
    if (emoji.id === null || emoji.id === undefined) return { name: emoji.name }
    return {
        name: emoji.name,
        id: emoji.id,
        ...(typeof emoji.animated === "boolean" ? { animated: emoji.animated } : {}),
    }
}

/**
 * Reactions already on a message by their canonical key. Fluxer stores a Unicode emoji with and without U+FE0F as two
 * separate reactions (fluxer_api/src/api/channel/services/interaction/MessageReactionService.ts:373-380), which share
 * one key here, so requests use the spelling found on the message
 */
interface ExistingReactions {
    /** Every spelling the bot itself reacted with */
    readonly own: ReadonlyMap<string, readonly ReactionEmoji[]>
    /** The first Unicode spelling anyone reacted with, which the bot joins instead of starting a second reaction */
    readonly present: ReadonlyMap<string, string>
}

function extractExistingReactions(summaries: readonly MessageReactionSummary[] | null | undefined): ExistingReactions {
    const own = new Map<string, ReactionEmoji[]>()
    const present = new Map<string, string>()
    for (const summary of summaries ?? []) {
        const emoji = normalizeSummaryEmoji(summary.emoji)
        const key = reactions.key(emoji)
        if (key === undefined) continue
        if (emoji.id === undefined && !present.has(key)) present.set(key, emoji.name)
        if (summary.me !== true) continue
        const spellings = own.get(key)
        if (spellings === undefined) own.set(key, [emoji])
        else spellings.push(emoji)
    }
    return { own, present }
}

function prepareDesiredEmojis(emojis: readonly ReactionEmojiInput[]): readonly NormalizedEmojiEntry[] {
    if (!Array.isArray(emojis)) throw new ConfigurationError("emoji", "Reaction emoji list must be an array")
    const entries: NormalizedEmojiEntry[] = []
    const seen = new Set<string>()
    for (const item of emojis) {
        const entry = normalizeReactionEntry(item)
        if (!seen.has(entry.key)) {
            seen.add(entry.key)
            entries.push(entry)
        }
    }
    return entries
}

function buildReactionRequestOptions(
    options: SyncReactionsOptions | undefined,
): ReactionRequestOptions & { readonly signal?: OperationSignal } {
    return {
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options?.sessionId === undefined ? {} : { sessionId: options.sessionId }),
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
    }
}

function expectReactionEcho(
    suppressor: EchoSuppressor | undefined,
    target: MessageReference,
    userId: string | undefined,
    emoji: ReactionEmojiInput,
): string | undefined {
    if (suppressor === undefined || userId === undefined) return undefined
    const echoKey = reactionEchoKey(target.channelId, target.id, userId, emoji)
    if (echoKey !== undefined) suppressor.expect(echoKey)
    return echoKey
}

function revokeReactionEchoOnDefiniteFailure(
    suppressor: EchoSuppressor | undefined,
    echoKey: string | undefined,
    error: unknown,
): boolean {
    if (suppressor === undefined || echoKey === undefined) return false
    const outcome = errors.outcome(error)
    return (outcome === "notDispatched" || outcome === "rejected") && suppressor.consume(echoKey)
}

function isReactionSyncAbortError(error: unknown): boolean {
    return (
        error instanceof CancelledError ||
        error instanceof ClientClosedError ||
        error instanceof ConfigurationError ||
        error instanceof SdkDefect ||
        errors.isRateLimited(error)
    )
}

async function applyDesiredReactions<E>(input: {
    readonly client: ReactionSyncClient<E>
    readonly target: MessageReference
    readonly desired: readonly NormalizedEmojiEntry[]
    readonly current: ExistingReactions
    readonly botUserId: string | undefined
    readonly options: SyncReactionsOptions | undefined
    readonly reqOptions: ReactionRequestOptions & { readonly signal?: OperationSignal }
    readonly continueOnError: boolean
    readonly failed: SyncReactionFailure<E>[]
}): Promise<Result<{ readonly added: readonly string[]; readonly existing: readonly string[] }, E | CancelledError>> {
    const { client, target, desired, current, botUserId, options, reqOptions, continueOnError, failed } = input
    const added: string[] = []
    const existing: string[] = []
    for (const entry of desired) {
        if (current.own.has(entry.key)) {
            existing.push(entry.key)
            continue
        }
        if (options?.signal?.aborted) return err(new CancelledError())
        const emoji = current.present.get(entry.key) ?? entry.emoji
        const echoKey = expectReactionEcho(options?.echoSuppressor, target, botUserId, emoji)
        const addRes = await resolveOutcome(client.messages.addReaction(target, emoji, reqOptions))
        if (addRes.isErr()) {
            revokeReactionEchoOnDefiniteFailure(options?.echoSuppressor, echoKey, addRes.error)
            if (!continueOnError || isReactionSyncAbortError(addRes.error)) return err(addRes.error)
            failed.push(Object.freeze({ key: entry.key, action: "add", error: addRes.error }))
            continue
        }
        added.push(entry.key)
    }
    return ok({ added, existing })
}

/** Every spelling of the bot's reactions whose key is not desired */
function staleReactions(
    current: ExistingReactions,
    desiredKeys: ReadonlySet<string>,
): readonly (readonly [string, ReactionEmoji])[] {
    return [...current.own]
        .filter(([key]) => !desiredKeys.has(key))
        .flatMap(([key, spellings]) => spellings.map((emoji) => [key, emoji] as const))
}

async function removeStaleReactions<E>(input: {
    readonly client: ReactionSyncClient<E>
    readonly target: MessageReference
    readonly desiredKeys: ReadonlySet<string>
    readonly current: ExistingReactions
    readonly botUserId: string | undefined
    readonly options: SyncReactionsOptions | undefined
    readonly reqOptions: ReactionRequestOptions & { readonly signal?: OperationSignal }
    readonly continueOnError: boolean
    readonly failed: SyncReactionFailure<E>[]
}): Promise<Result<readonly string[], E | CancelledError>> {
    const { client, target, desiredKeys, current, botUserId, options, reqOptions, continueOnError, failed } = input
    const removed = new Set<string>()
    if (options?.removeStale !== true || client.messages.removeReaction === undefined) return ok([])
    for (const [key, staleEmoji] of staleReactions(current, desiredKeys)) {
        if (options.signal?.aborted) return err(new CancelledError())
        const echoKey = expectReactionEcho(options.echoSuppressor, target, botUserId, staleEmoji)
        const removeRes = await resolveOutcome(client.messages.removeReaction(target, staleEmoji, reqOptions))
        if (removeRes.isErr()) {
            revokeReactionEchoOnDefiniteFailure(options.echoSuppressor, echoKey, removeRes.error)
            if (!continueOnError || isReactionSyncAbortError(removeRes.error)) return err(removeRes.error)
            failed.push(Object.freeze({ key, action: "remove", error: removeRes.error }))
            continue
        }
        removed.add(key)
    }
    return ok([...removed])
}

/**
 * Idempotently synchronize the bot's reactions on a message in declared order using normalized Unicode and custom
 * reaction keys, optionally removing stale bot-owned reactions.
 * Fluxer stores a Unicode emoji with and without U+FE0F as separate reactions. Either spelling on the message counts as the
 * desired emoji, a missing reaction joins the spelling already there and stale reactions are removed in every spelling
 *
 * @category Messages
 */
// oxlint-disable-next-line max-params -- preserves the five-argument public signature with optional trailing options
export function syncReactions<E = unknown>(
    client: ReactionSyncClient<E>,
    channelId: string,
    messageId: string,
    emojis: readonly ReactionEmojiInput[],
    options?: SyncReactionsOptions,
): ResultAsync<SyncReactionsResult<E>, E | CancelledError | ConfigurationError> {
    let cleanChannelId: string
    let cleanMessageId: string
    let desired: readonly NormalizedEmojiEntry[]
    let continueOnError: boolean
    try {
        if (options !== undefined && !isPlainObject(options))
            throw new ConfigurationError("configuration", "Reaction sync options must be an object")
        const resolvedChannelId = inputId(channelId)
        if (resolvedChannelId === undefined)
            throw new ConfigurationError("channelId", "The channelId must be a valid decimal string")
        cleanChannelId = resolvedChannelId
        const resolvedMessageId = inputId(messageId)
        if (resolvedMessageId === undefined)
            throw new ConfigurationError("message", "The messageId must be a valid decimal string")
        cleanMessageId = resolvedMessageId
        if (options?.botUserId !== undefined && inputId(options.botUserId) === undefined)
            throw new ConfigurationError("configuration", "The botUserId option must be a valid decimal string")
        if (options?.continueOnError !== undefined && typeof options.continueOnError !== "boolean")
            throw new ConfigurationError("configuration", "The continueOnError option must be a boolean")
        continueOnError = options?.continueOnError === true
        desired = prepareDesiredEmojis(emojis)
    } catch (error) {
        if (error instanceof ConfigurationError) return errAsync(error)
        throw error
    }
    const desiredKeys = new Set(desired.map((entry) => entry.key))
    const target: MessageReference = { channelId: cleanChannelId, id: cleanMessageId }
    const reqOptions = buildReactionRequestOptions(options)
    const fetchOptions: RequestOptions & { readonly signal?: OperationSignal } = {
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
    }

    return new ResultAsync(
        (async (): Promise<Result<SyncReactionsResult<E>, E | CancelledError | ConfigurationError>> => {
            if (options?.signal?.aborted) return err(new CancelledError())
            let summaries = options?.existing
            if (summaries === undefined && client.messages.fetch !== undefined) {
                const fetched = await resolveOutcome(client.messages.fetch(target, fetchOptions))
                if (fetched.isErr()) return err(fetched.error)
                summaries = fetched.value.reactions
            }
            const current = extractExistingReactions(summaries)
            const botUserId = options?.botUserId ?? client.users?.getSelf?.()?.id
            const failed: SyncReactionFailure<E>[] = []

            const addRes = await applyDesiredReactions({
                client,
                target,
                desired,
                current,
                botUserId,
                options,
                reqOptions,
                continueOnError,
                failed,
            })
            if (addRes.isErr()) return err(addRes.error)

            const removeRes = await removeStaleReactions({
                client,
                target,
                desiredKeys,
                current,
                botUserId,
                options,
                reqOptions,
                continueOnError,
                failed,
            })
            if (removeRes.isErr()) return err(removeRes.error)

            return ok(
                Object.freeze({
                    added: Object.freeze(addRes.value.added),
                    removed: Object.freeze(removeRes.value),
                    existing: Object.freeze(addRes.value.existing),
                    ...(continueOnError ? { failed: Object.freeze(failed) } : {}),
                }),
            )
        })(),
    )
}

function applyReactionsEffect<E>(input: {
    readonly client: ReactionSyncEffectClient<E>
    readonly target: MessageReference
    readonly desired: readonly NormalizedEmojiEntry[]
    readonly desiredKeys: ReadonlySet<string>
    readonly current: ExistingReactions
    readonly botUserId: string | undefined
    readonly options: Omit<SyncReactionsOptions, "signal"> | undefined
    readonly reqOptions: ReactionRequestOptions
    readonly continueOnError: boolean
}): Effect.Effect<SyncReactionsResult<E>, E> {
    const { client, target, desired, desiredKeys, current, botUserId, options, reqOptions, continueOnError } = input
    return Effect.gen(function* () {
        const added: string[] = []
        const existing: string[] = []
        const failed: SyncReactionFailure<E>[] = []
        for (const entry of desired) {
            if (current.own.has(entry.key)) {
                existing.push(entry.key)
                continue
            }
            const emoji = current.present.get(entry.key) ?? entry.emoji
            const echoKey = expectReactionEcho(options?.echoSuppressor, target, botUserId, emoji)
            const addOutcome = yield* Effect.result(client.messages.addReaction(target, emoji, reqOptions))
            if (addOutcome._tag === "Failure") {
                revokeReactionEchoOnDefiniteFailure(options?.echoSuppressor, echoKey, addOutcome.failure)
                if (!continueOnError || isReactionSyncAbortError(addOutcome.failure))
                    return yield* Effect.fail(addOutcome.failure)
                failed.push(Object.freeze({ key: entry.key, action: "add", error: addOutcome.failure }))
                continue
            }
            added.push(entry.key)
        }
        const removed = new Set<string>()
        if (options?.removeStale === true && client.messages.removeReaction !== undefined) {
            for (const [key, staleEmoji] of staleReactions(current, desiredKeys)) {
                const echoKey = expectReactionEcho(options.echoSuppressor, target, botUserId, staleEmoji)
                const removeOutcome = yield* Effect.result(
                    client.messages.removeReaction(target, staleEmoji, reqOptions),
                )
                if (removeOutcome._tag === "Failure") {
                    revokeReactionEchoOnDefiniteFailure(options.echoSuppressor, echoKey, removeOutcome.failure)
                    if (!continueOnError || isReactionSyncAbortError(removeOutcome.failure))
                        return yield* Effect.fail(removeOutcome.failure)
                    failed.push(Object.freeze({ key, action: "remove", error: removeOutcome.failure }))
                    continue
                }
                removed.add(key)
            }
        }
        return Object.freeze({
            added: Object.freeze(added),
            removed: Object.freeze([...removed]),
            existing: Object.freeze(existing),
            ...(continueOnError ? { failed: Object.freeze(failed) } : {}),
        })
    })
}

/**
 * Effect-native counterpart of {@link syncReactions} for Fluxerly Effect clients
 *
 * @category Messages
 */
// oxlint-disable-next-line max-params -- preserves the five-argument public signature with optional trailing options
export function syncReactionsEffect<E = unknown>(
    client: ReactionSyncEffectClient<E>,
    channelId: string,
    messageId: string,
    emojis: readonly ReactionEmojiInput[],
    options?: Omit<SyncReactionsOptions, "signal">,
): Effect.Effect<SyncReactionsResult<E>, E | ConfigurationError> {
    return Effect.gen(function* () {
        if (options !== undefined && !record(options))
            return yield* Effect.fail(
                new ConfigurationError("configuration", "Reaction sync options must be an object"),
            )
        const cleanChannelId = inputId(channelId)
        if (cleanChannelId === undefined)
            return yield* Effect.fail(
                new ConfigurationError("channelId", "The channelId must be a valid decimal string"),
            )
        const cleanMessageId = inputId(messageId)
        if (cleanMessageId === undefined)
            return yield* Effect.fail(new ConfigurationError("message", "The messageId must be a valid decimal string"))
        if (options?.botUserId !== undefined && inputId(options.botUserId) === undefined)
            return yield* Effect.fail(
                new ConfigurationError("configuration", "The botUserId option must be a valid decimal string"),
            )
        if (options?.continueOnError !== undefined && typeof options.continueOnError !== "boolean")
            return yield* Effect.fail(
                new ConfigurationError("configuration", "The continueOnError option must be a boolean"),
            )
        const continueOnError = options?.continueOnError === true
        let desired: readonly NormalizedEmojiEntry[]
        try {
            desired = prepareDesiredEmojis(emojis)
        } catch (error) {
            if (error instanceof ConfigurationError) return yield* Effect.fail(error)
            throw error
        }
        const desiredKeys = new Set(desired.map((entry) => entry.key))
        const target: MessageReference = { channelId: cleanChannelId, id: cleanMessageId }
        const reqOptions: ReactionRequestOptions = {
            ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
            ...(options?.sessionId === undefined ? {} : { sessionId: options.sessionId }),
        }
        const fetchOptions: RequestOptions = options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }

        let summaries = options?.existing
        if (summaries === undefined && client.messages.fetch !== undefined) {
            const fetched = yield* client.messages.fetch(target, fetchOptions)
            summaries = fetched.reactions
        }
        const current = extractExistingReactions(summaries)
        const botUserId =
            options?.botUserId !== undefined
                ? options.botUserId
                : client.users?.getSelf !== undefined
                  ? (yield* client.users.getSelf())?.id
                  : undefined

        return yield* applyReactionsEffect({
            client,
            target,
            desired,
            desiredKeys,
            current,
            botUserId,
            options,
            reqOptions,
            continueOnError,
        })
    })
}

function toSendAndEditInputs(desired: PanelMessageInput): {
    readonly sendInput: MessageInput | MessageBuilder<true> | string
    readonly editInput: EditMessageInput
} {
    if (typeof desired === "string")
        return {
            sendInput: desired,
            editInput: {
                content: desired,
                ...(desired === "" ? {} : { embeds: [] }),
                allowedMentions: AllowedMentions.none,
            },
        }
    if (!(desired instanceof MessageBuilder) && !record(desired))
        throw new ConfigurationError(
            "message",
            "Panel sync desired message must be a string, MessageBuilder or message object",
        )
    const built = desired instanceof MessageBuilder ? desired.build() : desired
    const editPayload: Record<string, unknown> = {}
    if ("content" in built && built.content !== undefined) editPayload.content = built.content
    if ("embeds" in built && built.embeds !== undefined) editPayload.embeds = built.embeds
    if ("attachments" in built && built.attachments !== undefined) editPayload.attachments = built.attachments
    if ("allowedMentions" in built && built.allowedMentions !== undefined)
        editPayload.allowedMentions = built.allowedMentions
    if ("flags" in built && built.flags !== undefined) editPayload.flags = built.flags
    // Fluxer leaves a part that an edit omits as it was, so the missing half of a panel is cleared explicitly. Empty text
    // matches what Fluxer stores for no text, while null would mark every sync as an edit
    // (fluxer_api/src/api/channel/services/message/MessagePersistenceService.ts:621-638, 716-750)
    if (editPayload.content && editPayload.embeds === undefined) editPayload.embeds = []
    if (Array.isArray(editPayload.embeds) && editPayload.embeds.length > 0) editPayload.content ??= ""
    // A send allows no mentions by default, while an edit that leaves the setting out stores every mention of its text
    // (getEffectiveAllowedMentionsForEdit in fluxer_api/src/api/channel/services/message/MessageEditService.ts at dceea4e2)
    if (editPayload.content !== undefined || editPayload.embeds !== undefined)
        editPayload.allowedMentions ??= AllowedMentions.none
    return {
        sendInput: desired instanceof MessageBuilder ? desired : (built as MessageInput),
        editInput: editPayload as unknown as EditMessageInput,
    }
}

/** Text as Fluxer stores it, where an empty value counts as omitted */
function normalizeOmittedEmbedText(value: string | undefined): string | undefined {
    return value === undefined || value === "" ? undefined : normalizeText(value)
}

function embedTimestampMatches(actual: string | undefined, expected: number | string | undefined): boolean {
    if (expected === undefined) return actual === undefined
    if (actual === expected) return true
    if (actual === undefined) return false
    const actualMs = Date.parse(actual)
    const expectedMs = typeof expected === "number" ? expected : Date.parse(expected)
    return Number.isFinite(actualMs) && Number.isFinite(expectedMs) && actualMs === expectedMs
}

function embedFieldsMatch(actual: Embed["fields"], expected: NonNullable<EmbedInput["fields"]>): boolean {
    const actualFields = actual ?? []
    if (actualFields.length !== expected.length) return false
    for (let index = 0; index < expected.length; index++) {
        const actualField = actualFields[index]!
        const expectedField = expected[index]!
        if (
            actualField.name !== normalizeText(expectedField.name) ||
            actualField.value !== normalizeText(expectedField.value) ||
            (actualField.inline ?? false) !== (expectedField.inline ?? false)
        )
            return false
    }
    return true
}

function embedMediaMatches(actual: Embed["image"], expected: EmbedInput["image"]): boolean {
    const desired = expected !== undefined && expected.url !== "" ? expected : undefined
    if (desired === undefined) return actual === undefined
    if (actual === undefined) return false
    if (actual.url !== normalizeText(desired.url)) return false
    return normalizeOmittedEmbedText(actual.description) === normalizeOmittedEmbedText(desired.description)
}

function embedMetaMatches(actual: Embed, expected: EmbedInput): boolean {
    const expectedAuthor = expected.author !== undefined && expected.author.name !== "" ? expected.author : undefined
    if (expectedAuthor === undefined) {
        if (actual.author !== undefined) return false
    } else {
        if (actual.author === undefined) return false
        if (actual.author.name !== normalizeText(expectedAuthor.name)) return false
        if (normalizeOmittedEmbedText(actual.author.url) !== normalizeOmittedEmbedText(expectedAuthor.url)) return false
        if (normalizeOmittedEmbedText(actual.author.iconUrl) !== normalizeOmittedEmbedText(expectedAuthor.iconUrl))
            return false
    }
    const expectedFooter = expected.footer !== undefined && expected.footer.text !== "" ? expected.footer : undefined
    if (expectedFooter === undefined) {
        if (actual.footer !== undefined) return false
    } else {
        if (actual.footer === undefined) return false
        if (actual.footer.text !== normalizeText(expectedFooter.text)) return false
        if (normalizeOmittedEmbedText(actual.footer.iconUrl) !== normalizeOmittedEmbedText(expectedFooter.iconUrl))
            return false
    }
    if (!embedMediaMatches(actual.image, expected.image)) return false
    if (!embedMediaMatches(actual.thumbnail, expected.thumbnail)) return false
    return true
}

function embedMatchesDesired(actual: Embed, expectedInput: EmbedInput | EmbedBuilder): boolean {
    const expected = expectedInput instanceof EmbedBuilder ? expectedInput.build() : expectedInput
    if (normalizeOmittedEmbedText(actual.title) !== normalizeOmittedEmbedText(expected.title)) return false
    if (normalizeOmittedEmbedText(actual.description) !== normalizeOmittedEmbedText(expected.description)) return false
    if (normalizeOmittedEmbedText(actual.url) !== normalizeOmittedEmbedText(expected.url)) return false
    const color = expected.color
    if (color === undefined) {
        if (actual.color !== undefined && actual.color !== 0) return false
    } else if (actual.color !== (parseEmbedColor(color) ?? color)) return false
    if (!embedTimestampMatches(actual.timestamp, expected.timestamp)) return false
    if (!embedMetaMatches(actual, expected)) return false
    if (!embedFieldsMatch(actual.fields, expected.fields ?? [])) return false
    return true
}

/**
 * Whether a panel found after a lost response already shows the desired state, so it is not edited again. Fluxer trims
 * the text, adds link previews to a panel without embeds of its own and keeps its own bits in the flags. It returns no
 * embeds while SuppressEmbeds is set, so hidden embeds stay unconfirmed and are written again
 */
function recoveredMatchesDesired(recovered: MessageCore, editInput: EditMessageInput): boolean {
    const { content, embeds, flags } = editInput
    const stored = recovered as { readonly embeds?: readonly Embed[]; readonly flags?: unknown }
    const storedFlags = typeof stored.flags === "number" ? stored.flags : 0
    if (content !== undefined && (recovered.content ?? "") !== normalizeText(content ?? "")) return false
    if (embeds !== undefined) {
        if (!Array.isArray(stored.embeds)) return false
        const own = (storedFlags & MessageFlags.EmbedsFromLinks) === 0 ? (stored.embeds as readonly Embed[]) : []
        if (own.length !== embeds.length) return false
        for (let index = 0; index < embeds.length; index++) {
            if (!embedMatchesDesired(own[index]!, embeds[index]!)) return false
        }
    }
    return flags === undefined || typeof stored.flags !== "number" || (storedFlags & editableFlags) === flags
}

function extractMessageReactions(message: MessageCore): readonly MessageReactionSummary[] | null | undefined {
    return "reactions" in message
        ? (message as { readonly reactions?: readonly MessageReactionSummary[] | null }).reactions
        : undefined
}

function validateSyncPanelOptions<M extends MessageCore>(
    options: SyncPanelOptions<M>,
): {
    readonly channelId: string
    readonly historyLimit: number
} {
    if (!record(options)) throw new ConfigurationError("configuration", "Panel sync options must be an object")
    const channelId = inputId(options.channelId)
    if (channelId === undefined)
        throw new ConfigurationError("channelId", "Panel sync channelId must be a valid decimal string")
    if (typeof options.loadMessageId !== "function")
        throw new ConfigurationError("configuration", "Panel sync loadMessageId must be a function")
    if (typeof options.saveMessageId !== "function")
        throw new ConfigurationError("configuration", "Panel sync saveMessageId must be a function")
    if (options.botUserId !== undefined && inputId(options.botUserId) === undefined)
        throw new ConfigurationError("configuration", "Panel sync botUserId must be a valid decimal string")
    const historyLimit = options.historyLimit ?? defaultHistoryLimit
    if (!integerInRange(historyLimit, 1, 100))
        throw new ConfigurationError("limit", "Panel sync historyLimit must be an integer from 1 through 100")
    if (options.reactions !== undefined) prepareDesiredEmojis(options.reactions)
    return { channelId, historyLimit }
}

/**
 * Idempotently synchronize a persistent panel message by editing an existing stored message, re-posting only on
 * confirmed `UNKNOWN_MESSAGE` 404, reconciling uncertain write outcomes via optional history sweep instead of
 * duplicating, persisting the message ID and synchronizing desired reactions.
 * A panel deleted between its edit and its reactions fails with that `UNKNOWN_MESSAGE` error, and the next call posts it again
 *
 * @category Messages
 */
export function syncPanel<M extends MessageCore = Message, EMessage = unknown, ESend = EMessage>(
    client: PanelClient<M, EMessage, ESend>,
    options: SyncPanelOptions<M>,
): ResultAsync<SyncPanelResult<M>, EMessage | ESend | CancelledError | ConfigurationError | ApplicationError> {
    let channelId: string
    let historyLimit: number
    let sendInput: MessageInput | MessageBuilder<true> | string
    let editInput: EditMessageInput
    try {
        ;({ channelId, historyLimit } = validateSyncPanelOptions(options))
        ;({ sendInput, editInput } = toSendAndEditInputs(options.desired))
    } catch (error) {
        if (error instanceof ConfigurationError) return errAsync(error)
        throw error
    }
    const reqOptions: RequestOptions & { readonly signal?: OperationSignal } = {
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
    }

    const loadStoredId = async (): Promise<Result<string | null | undefined, ApplicationError>> => {
        try {
            return ok(await options.loadMessageId())
        } catch (error) {
            return err(new ApplicationError("syncPanel loadMessageId", error))
        }
    }

    const persistMessageId = async (messageId: string): Promise<Result<void, ApplicationError>> => {
        try {
            await options.saveMessageId(messageId)
            return ok(undefined)
        } catch (error) {
            return err(new ApplicationError("syncPanel saveMessageId", error))
        }
    }

    const finalizePanel = async (
        action: SyncPanelResult<M>["action"],
        message: M,
        isFreshMessage: boolean,
    ): Promise<
        Result<SyncPanelResult<M>, EMessage | ESend | CancelledError | ConfigurationError | ApplicationError>
    > => {
        if (options.reactions === undefined) return ok(Object.freeze({ action, message }))
        const existing = isFreshMessage ? [] : extractMessageReactions(message)
        const reactionsRes = await syncReactions(client, channelId, message.id, options.reactions, {
            ...(existing === undefined ? {} : { existing }),
            removeStale: isFreshMessage ? false : options.removeStaleReactions === true,
            ...(options.echoSuppressor === undefined ? {} : { echoSuppressor: options.echoSuppressor }),
            ...(options.botUserId === undefined ? {} : { botUserId: options.botUserId }),
            ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
        })
        if (reactionsRes.isErr()) return err(reactionsRes.error)
        return ok(Object.freeze({ action, message, reactions: reactionsRes.value }))
    }

    const sweepForMatch = async (): Promise<M | undefined> => {
        if (options.matchUncertain === undefined || client.messages.fetchHistory === undefined) return undefined
        const historyRes = await resolveOutcome(
            client.messages.fetchHistory(channelId, { limit: historyLimit }, reqOptions),
        )
        if (historyRes.isErr()) return undefined
        return historyRes.value.find((candidate) => options.matchUncertain!(candidate))
    }

    const tryRecover = async (
        failure: EMessage | ESend,
        previousId: string | undefined,
        reapplyEditIfStale: boolean,
    ): Promise<
        Result<SyncPanelResult<M>, EMessage | ESend | CancelledError | ConfigurationError | ApplicationError>
    > => {
        if (errors.outcome(failure) !== "unknown") return err(failure)
        const recovered = await sweepForMatch()
        if (recovered === undefined) return err(failure)
        if (recovered.id !== previousId) {
            const saved = await persistMessageId(recovered.id)
            if (saved.isErr()) return err(saved.error)
        }
        let winning = recovered
        if (reapplyEditIfStale && !recoveredMatchesDesired(recovered, editInput)) {
            if (options.signal?.aborted) return err(new CancelledError())
            const reEditRes = await resolveOutcome(
                client.messages.edit({ channelId, id: recovered.id }, editInput, reqOptions),
            )
            if (reEditRes.isErr()) return err(reEditRes.error)
            winning = reEditRes.value
        }
        return await finalizePanel("recovered", winning, false)
    }

    return new ResultAsync(
        (async (): Promise<
            Result<SyncPanelResult<M>, EMessage | ESend | CancelledError | ConfigurationError | ApplicationError>
        > => {
            if (options.signal?.aborted) return err(new CancelledError())
            const rawStoredRes = await loadStoredId()
            if (rawStoredRes.isErr()) return err(rawStoredRes.error)
            const rawStoredId = rawStoredRes.value
            let storedId = rawStoredId === null || rawStoredId === undefined ? undefined : inputId(rawStoredId)
            if (rawStoredId !== null && rawStoredId !== undefined && storedId === undefined)
                return err(new ConfigurationError("message", "Stored panel message ID must be a valid decimal string"))

            if (storedId === undefined && options.adoptExisting === true && options.matchUncertain !== undefined) {
                const adopted = await sweepForMatch()
                if (adopted !== undefined) {
                    storedId = adopted.id
                    const saved = await persistMessageId(adopted.id)
                    if (saved.isErr()) return err(saved.error)
                }
            }

            let wasRepost = false
            if (storedId !== undefined) {
                const editRes = await resolveOutcome(
                    client.messages.edit({ channelId, id: storedId }, editInput, reqOptions),
                )
                if (editRes.isOk()) return await finalizePanel("edited", editRes.value, false)
                if (!errors.isNotFound(editRes.error, "message")) return await tryRecover(editRes.error, storedId, true)
                wasRepost = true
            }

            if (options.signal?.aborted) return err(new CancelledError())
            const sendRes = await resolveOutcome(client.messages.send(channelId, sendInput, reqOptions))
            if (sendRes.isOk()) {
                const saved = await persistMessageId(sendRes.value.id)
                if (saved.isErr()) return err(saved.error)
                return await finalizePanel(wasRepost ? "reposted" : "created", sendRes.value, true)
            }
            return await tryRecover(sendRes.error, undefined, false)
        })(),
    )
}

/**
 * Effect-native counterpart of {@link syncPanel} for Fluxerly Effect clients
 *
 * @category Messages
 */
export function syncPanelEffect<M extends MessageCore = Message, EMessage = unknown, ESend = EMessage>(
    client: PanelEffectClient<M, EMessage, ESend>,
    options: Omit<SyncPanelOptions<M>, "signal">,
): Effect.Effect<SyncPanelResult<M>, EMessage | ESend | ConfigurationError | ApplicationError> {
    return Effect.gen(function* () {
        let channelId: string
        let historyLimit: number
        let sendInput: MessageInput | MessageBuilder<true> | string
        let editInput: EditMessageInput
        try {
            ;({ channelId, historyLimit } = validateSyncPanelOptions(options))
            ;({ sendInput, editInput } = toSendAndEditInputs(options.desired))
        } catch (error) {
            if (error instanceof ConfigurationError) return yield* Effect.fail(error)
            throw error
        }
        const reqOptions: RequestOptions = options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }

        const loadStoredId = () =>
            Effect.tryPromise({
                try: () => Promise.resolve().then(() => options.loadMessageId()),
                catch: (error) => new ApplicationError("syncPanelEffect loadMessageId", error),
            })

        const persistMessageId = (messageId: string) =>
            Effect.tryPromise({
                try: () => Promise.resolve().then(() => options.saveMessageId(messageId)),
                catch: (error) => new ApplicationError("syncPanelEffect saveMessageId", error),
            })

        const maybeSyncReactions = (message: M, isFreshMessage: boolean) => {
            if (options.reactions === undefined) return Effect.succeed(undefined)
            const existing = isFreshMessage ? [] : extractMessageReactions(message)
            return syncReactionsEffect(client, channelId, message.id, options.reactions, {
                ...(existing === undefined ? {} : { existing }),
                removeStale: isFreshMessage ? false : options.removeStaleReactions === true,
                ...(options.echoSuppressor === undefined ? {} : { echoSuppressor: options.echoSuppressor }),
                ...(options.botUserId === undefined ? {} : { botUserId: options.botUserId }),
                ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
            })
        }

        const sweepForMatch = () =>
            Effect.gen(function* () {
                if (options.matchUncertain === undefined || client.messages.fetchHistory === undefined) return undefined
                const outcome = yield* Effect.result(
                    client.messages.fetchHistory(channelId, { limit: historyLimit }, reqOptions),
                )
                if (outcome._tag === "Failure") return undefined
                return outcome.success.find((candidate) => options.matchUncertain!(candidate))
            })

        const rawStoredId = yield* loadStoredId()
        let storedId = rawStoredId === null || rawStoredId === undefined ? undefined : inputId(rawStoredId)
        if (rawStoredId !== null && rawStoredId !== undefined && storedId === undefined)
            return yield* Effect.fail(
                new ConfigurationError("message", "Stored panel message ID must be a valid decimal string"),
            )

        if (storedId === undefined && options.adoptExisting === true && options.matchUncertain !== undefined) {
            const adopted = yield* sweepForMatch()
            if (adopted !== undefined) {
                storedId = adopted.id
                yield* persistMessageId(adopted.id)
            }
        }

        let wasRepost = false
        if (storedId !== undefined) {
            const editOutcome = yield* Effect.result(
                client.messages.edit({ channelId, id: storedId }, editInput, reqOptions),
            )
            if (editOutcome._tag === "Success") {
                const synced = yield* maybeSyncReactions(editOutcome.success, false)
                return Object.freeze({
                    action: "edited" as const,
                    message: editOutcome.success,
                    ...(synced === undefined ? {} : { reactions: synced }),
                })
            }
            if (errors.isNotFound(editOutcome.failure, "message")) {
                wasRepost = true
            } else if (errors.outcome(editOutcome.failure) === "unknown") {
                const recovered = yield* sweepForMatch()
                if (recovered !== undefined) {
                    if (recovered.id !== storedId) yield* persistMessageId(recovered.id)
                    let winning = recovered
                    if (!recoveredMatchesDesired(recovered, editInput)) {
                        winning = yield* client.messages.edit({ channelId, id: recovered.id }, editInput, reqOptions)
                    }
                    const synced = yield* maybeSyncReactions(winning, false)
                    return Object.freeze({
                        action: "recovered" as const,
                        message: winning,
                        ...(synced === undefined ? {} : { reactions: synced }),
                    })
                }
                return yield* Effect.fail(editOutcome.failure)
            } else {
                return yield* Effect.fail(editOutcome.failure)
            }
        }

        const sendOutcome = yield* Effect.result(client.messages.send(channelId, sendInput, reqOptions))
        if (sendOutcome._tag === "Success") {
            yield* persistMessageId(sendOutcome.success.id)
            const synced = yield* maybeSyncReactions(sendOutcome.success, true)
            return Object.freeze({
                action: wasRepost ? ("reposted" as const) : ("created" as const),
                message: sendOutcome.success,
                ...(synced === undefined ? {} : { reactions: synced }),
            })
        }

        if (errors.outcome(sendOutcome.failure) === "unknown") {
            const recovered = yield* sweepForMatch()
            if (recovered !== undefined) {
                yield* persistMessageId(recovered.id)
                const synced = yield* maybeSyncReactions(recovered, false)
                return Object.freeze({
                    action: "recovered" as const,
                    message: recovered,
                    ...(synced === undefined ? {} : { reactions: synced }),
                })
            }
        }
        return yield* Effect.fail(sendOutcome.failure)
    })
}

/** The exact emoji of a reaction event as request input, which is plain text for a Unicode emoji */
const eventEmoji = (emoji: ReactionEmoji): ReactionEmojiInput => (emoji.id === undefined ? emoji.name : emoji)

function isEventClient(value: unknown): value is ReactionEventClient {
    return typeof value === "object" && value !== null && typeof (value as { on?: unknown }).on === "function"
}

function attachReactionController(
    eventClient: ReactionEventClient,
    onSingle: (reaction: MessageReaction) => Promise<unknown>,
    onBatch: (batch: MessageReactionBatch) => Promise<unknown>,
    onRemove?: (reaction: MessageReaction) => Promise<unknown>,
): ReactionControllerHandle {
    const subs: ReactionSubscriptionHandle[] = []
    try {
        subs.push(eventClient.on("messageReactionAdd", (reaction) => onSingle(reaction)))
        subs.push(eventClient.on("messageReactionAddMany", (batch) => onBatch(batch)))
        if (onRemove !== undefined) {
            subs.push(eventClient.on("messageReactionRemove", (reaction) => onRemove(reaction)))
        }
    } catch (error) {
        for (const sub of subs) sub.close()
        throw error
    }
    let closed = false
    const close = () => {
        if (closed) return
        closed = true
        for (const sub of subs) sub.close()
    }
    return Object.freeze({
        close,
        async [Symbol.asyncDispose](): Promise<void> {
            close()
            for (const sub of subs) {
                const dispose = sub[Symbol.asyncDispose]
                if (typeof dispose === "function") await dispose.call(sub)
            }
        },
    })
}

function expandBatchEntries(batch: MessageReactionBatch): readonly MessageReaction[] {
    return batch.reactions.map((entry) => ({
        id: batch.id,
        channelId: batch.channelId,
        ...(batch.guildId === undefined ? {} : { guildId: batch.guildId }),
        ...(batch.sessionId === undefined ? {} : { sessionId: batch.sessionId }),
        userId: entry.userId,
        emoji: entry.emoji,
        ...(entry.member === undefined ? {} : { member: entry.member }),
    }))
}

/** Handle every entry of a batch in order. A failed entry does not stop the ones after it, and its error is thrown last */
async function handleEachEntry<T>(
    batch: MessageReactionBatch,
    handle: (reaction: MessageReaction) => Promise<T>,
): Promise<readonly T[]> {
    const results: T[] = []
    const errors: unknown[] = []
    for (const entry of expandBatchEntries(batch)) {
        try {
            results.push(await handle(entry))
        } catch (error) {
            errors.push(error)
        }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, "Several reactions in one batch failed")
    return Object.freeze(results)
}

/** Finish the cleanup of a reaction whose callback failed, then throw the callback's error with any cleanup failure */
async function cleanUpAfterFailure(error: unknown, cleanUp: () => Promise<unknown>): Promise<never> {
    try {
        await cleanUp()
    } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "A reaction callback failed, and so did removing the reaction")
    }
    throw error
}

/**
 * Create a reaction action bar controller that maps normalized emojis to callbacks and removes acting users'
 * reactions with automatic self-echo suppression
 *
 * @category Messages
 */
export function createReactionActionBar<E = unknown>(options: ReactionActionBarOptions<E>): ReactionActionBar<E> {
    if (!record(options)) throw new ConfigurationError("configuration", "Reaction action bar options must be an object")
    const filterChannelId = options.channelId === undefined ? undefined : inputId(options.channelId)
    if (options.channelId !== undefined && filterChannelId === undefined)
        throw new ConfigurationError("channelId", "Reaction action bar channelId must be a valid decimal string")
    const filterMessageId = options.messageId === undefined ? undefined : inputId(options.messageId)
    if (options.messageId !== undefined && filterMessageId === undefined)
        throw new ConfigurationError("message", "Reaction action bar messageId must be a valid decimal string")
    if (options.botUserId !== undefined && inputId(options.botUserId) === undefined)
        throw new ConfigurationError("configuration", "Reaction action bar botUserId must be a valid decimal string")

    const rawActions: readonly ReactionAction[] = Array.isArray(options.actions)
        ? options.actions
        : record(options.actions)
          ? Object.entries(options.actions).map(([emoji, run]) => ({ emoji, run }))
          : (() => {
                throw new ConfigurationError(
                    "configuration",
                    "Reaction action bar actions must be an array or an emoji-to-callback record",
                )
            })()

    if (rawActions.length === 0)
        throw new ConfigurationError("configuration", "Reaction action bar must define at least one action")

    const bindings: {
        readonly key: string
        readonly emoji: ReactionEmojiInput
        readonly run: ReactionAction["run"]
    }[] = []
    const seen = new Set<string>()
    for (const action of rawActions) {
        if (!record(action) || typeof action.run !== "function")
            throw new ConfigurationError("handler", "Each reaction action must provide an emoji and a run function")
        const normalized = normalizeReactionEntry(action.emoji)
        if (seen.has(normalized.key))
            throw new ConfigurationError("emoji", "Reaction action bar must not declare duplicate emojis")
        seen.add(normalized.key)
        bindings.push({ key: normalized.key, emoji: normalized.emoji, run: action.run })
    }

    const echoSuppressor = options.echoSuppressor ?? createEchoSuppressor()
    const shouldRemove = options.removeReaction !== false

    const handle = async (reaction: MessageReaction): Promise<ReactionActionOutcome<E>> => {
        if (filterChannelId !== undefined && reaction.channelId !== filterChannelId)
            return Object.freeze({ handled: false, removed: false })
        if (filterMessageId !== undefined && reaction.id !== filterMessageId)
            return Object.freeze({ handled: false, removed: false })
        const botId = options.botUserId ?? options.client.users?.getSelf?.()?.id
        if (botId !== undefined && reaction.userId === botId) return Object.freeze({ handled: false, removed: false })

        const matched = bindings.find((binding) => reactions.matches(binding.emoji, reaction.emoji))
        if (matched === undefined) return Object.freeze({ handled: false, removed: false })

        const finish = async (): Promise<ReactionActionOutcome<E>> => {
            if (!shouldRemove) return Object.freeze({ handled: true, matchedKey: matched.key, removed: false })
            const echoKey = reactionEchoKey(reaction.channelId, reaction.id, reaction.userId, reaction.emoji)
            if (echoKey !== undefined) echoSuppressor.expect(echoKey)
            const removeRes = await resolveOutcome(
                options.client.messages.removeUserReaction(
                    { channelId: reaction.channelId, id: reaction.id },
                    eventEmoji(reaction.emoji),
                    reaction.userId,
                ),
            )
            if (removeRes.isErr()) {
                revokeReactionEchoOnDefiniteFailure(echoSuppressor, echoKey, removeRes.error)
                options.onRemoveError?.(removeRes.error, reaction)
                return Object.freeze({
                    handled: true,
                    matchedKey: matched.key,
                    removed: false,
                    removeError: removeRes.error,
                })
            }
            return Object.freeze({ handled: true, matchedKey: matched.key, removed: true })
        }
        try {
            await matched.run(reaction)
        } catch (error) {
            // Without this removal the user would have to take the reaction back before trying again
            return await cleanUpAfterFailure(error, finish)
        }
        return await finish()
    }

    const handleBatch = (batch: MessageReactionBatch): Promise<readonly ReactionActionOutcome<E>[]> =>
        handleEachEntry(batch, handle)

    const isSelfEcho = (reaction: MessageReaction): boolean => {
        const key = reactionEchoKey(reaction.channelId, reaction.id, reaction.userId, reaction.emoji)
        return key === undefined ? false : echoSuppressor.consume(key)
    }

    const attach = (eventClient?: ReactionEventClient): ReactionControllerHandle => {
        const target = eventClient ?? (isEventClient(options.client) ? options.client : undefined)
        if (target === undefined)
            throw new ConfigurationError("configuration", "Attach requires a client that provides client.on")
        return attachReactionController(target, handle, handleBatch)
    }

    return Object.freeze({ echoSuppressor, handle, handleBatch, isSelfEcho, attach })
}

/** The exact spellings of each option a user currently has on the message, by canonical key */
type ActiveSpellings = Map<string, readonly ReactionEmojiInput[]>

/** Echoes expected for one option, and the events that showed a removal found a reaction, as each reader saw them */
interface UnconfirmedRemovals {
    expected: number
    received: number
    consumed: number
}

/** What a reaction radio remembers about one user on one message */
interface RadioUser {
    /** Undefined until the user's first accepted selection, when their earlier reactions are still unknown */
    active: ActiveSpellings | undefined
    /** Removals of options the user may never have picked, by option key, until the user adds that option */
    readonly unconfirmed: Map<string, UnconfirmedRemovals>
    /** When the user last added each option, by a counter shared by all users */
    readonly arrivals: Map<string, number>
}

const emojiName = (emoji: ReactionEmojiInput): string => (typeof emoji === "string" ? emoji : emoji.name)

function unconfirmedRemovals(user: RadioUser, key: string): UnconfirmedRemovals {
    const removals = user.unconfirmed.get(key) ?? { expected: 0, received: 0, consumed: 0 }
    user.unconfirmed.set(key, removals)
    return removals
}

function addSpelling(active: ActiveSpellings, key: string, emoji: ReactionEmojiInput): void {
    const spellings = active.get(key) ?? []
    if (!spellings.some((known) => emojiName(known) === emojiName(emoji))) active.set(key, [...spellings, emoji])
}

/**
 * The spellings an option can have on a message the radio has seen no reaction from. Earlier SDK versions added Unicode
 * reactions without U+FE0F, and Fluxer keeps the two spellings as separate reactions
 */
function possibleSpellings(emoji: ReactionEmojiInput): readonly ReactionEmojiInput[] {
    if (typeof emoji !== "string") return [emoji]
    return [...new Set([emoji, reactions.normalizeUnicode(emoji)])]
}

function normalizeRadioOption(entry: ReactionEmojiInput | ReactionRadioOption): ReactionRadioSelection {
    if (record(entry) && "emoji" in entry) {
        const option = entry as ReactionRadioOption
        const normalized = normalizeReactionEntry(option.emoji)
        const value = option.value === undefined ? normalized.key : option.value
        if (typeof value !== "string")
            throw new ConfigurationError("configuration", "Reaction radio option value must be a string")
        return Object.freeze({ key: normalized.key, value, emoji: normalized.emoji })
    }
    const normalized = normalizeReactionEntry(entry as ReactionEmojiInput)
    return Object.freeze({ key: normalized.key, value: normalized.key, emoji: normalized.emoji })
}

/**
 * Create an exclusive-choice reaction radio controller that removes a user's conflicting option reactions whenever
 * they pick a new option, with optional selection guarding and self-echo suppression
 *
 * @category Messages
 */
export function createReactionRadio<E = unknown>(options: ReactionRadioOptions<E>): ReactionRadio<E> {
    if (!record(options)) throw new ConfigurationError("configuration", "Reaction radio options must be an object")
    const filterChannelId = options.channelId === undefined ? undefined : inputId(options.channelId)
    if (options.channelId !== undefined && filterChannelId === undefined)
        throw new ConfigurationError("channelId", "Reaction radio channelId must be a valid decimal string")
    const filterMessageId = options.messageId === undefined ? undefined : inputId(options.messageId)
    if (options.messageId !== undefined && filterMessageId === undefined)
        throw new ConfigurationError("message", "Reaction radio messageId must be a valid decimal string")
    if (options.botUserId !== undefined && inputId(options.botUserId) === undefined)
        throw new ConfigurationError("configuration", "Reaction radio botUserId must be a valid decimal string")
    if (!Array.isArray(options.options) || options.options.length < 2)
        throw new ConfigurationError("emoji", "Reaction radio requires at least two distinct emoji options")

    const choices: ReactionRadioSelection[] = []
    const seen = new Set<string>()
    for (const rawChoice of options.options) {
        const choice = normalizeRadioOption(rawChoice)
        if (seen.has(choice.key))
            throw new ConfigurationError("emoji", "Reaction radio options must not contain duplicate emojis")
        seen.add(choice.key)
        choices.push(choice)
    }

    const echoSuppressor = options.echoSuppressor ?? createEchoSuppressor()
    const trackedUsers = new Map<string, RadioUser>()
    const userQueues = new Map<string, Promise<void>>()

    /** The tracked state of one user on one message, kept for the most recently active users */
    const trackUser = (userKey: string): RadioUser => {
        const user = trackedUsers.get(userKey) ?? { active: undefined, unconfirmed: new Map(), arrivals: new Map() }
        trackedUsers.delete(userKey)
        trackedUsers.set(userKey, user)
        while (trackedUsers.size > maxRadioTrackedSelections) {
            const oldest = trackedUsers.keys().next()
            if (oldest.done) break
            trackedUsers.delete(oldest.value)
        }
        return user
    }
    let arrivals = 0

    const enqueueForUser = async <T>(userKey: string, run: () => Promise<T>): Promise<T> => {
        const previous = userQueues.get(userKey) ?? Promise.resolve()
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        const tail = previous.then(() => gate)
        userQueues.delete(userKey)
        userQueues.set(userKey, tail)
        while (userQueues.size > maxRadioTrackedSelections) {
            const oldest = userQueues.keys().next()
            if (oldest.done) break
            userQueues.delete(oldest.value)
        }
        try {
            await previous
            return await run()
        } finally {
            release()
            if (userQueues.get(userKey) === tail) userQueues.delete(userKey)
        }
    }

    const matchReactionChoice = (reaction: MessageReaction): ReactionRadioSelection | undefined => {
        if (filterChannelId !== undefined && reaction.channelId !== filterChannelId) return undefined
        if (filterMessageId !== undefined && reaction.id !== filterMessageId) return undefined
        const botId = options.botUserId ?? options.client.users?.getSelf?.()?.id
        if (botId !== undefined && reaction.userId === botId) return undefined
        return choices.find((choice) => reactions.matches(choice.emoji, reaction.emoji))
    }

    const userKeyOf = (reaction: MessageReaction) => `${reaction.channelId}:${reaction.id}:${reaction.userId}`

    /** Remove one reaction, registering its echo first. A failure is reported and returned */
    const removeReaction = async (
        reaction: MessageReaction,
        emoji: ReactionEmojiInput,
        unconfirmed?: UnconfirmedRemovals,
    ): Promise<Result<void, E>> => {
        const echoKey = reactionEchoKey(reaction.channelId, reaction.id, reaction.userId, emoji)
        if (echoKey !== undefined) {
            echoSuppressor.expect(echoKey)
            if (unconfirmed !== undefined) unconfirmed.expected++
        }
        const removeRes = await resolveOutcome(
            options.client.messages.removeUserReaction(
                { channelId: reaction.channelId, id: reaction.id },
                emoji,
                reaction.userId,
            ),
        )
        if (removeRes.isErr()) {
            const revoked = revokeReactionEchoOnDefiniteFailure(echoSuppressor, echoKey, removeRes.error)
            if (revoked && unconfirmed !== undefined) unconfirmed.expected--
            options.onRemoveError?.(removeRes.error, reaction, emoji)
            return err(removeRes.error)
        }
        return ok(undefined)
    }

    const handle = async (reaction: MessageReaction): Promise<ReactionRadioOutcome<E>> => {
        const selected = matchReactionChoice(reaction)
        if (selected === undefined)
            return Object.freeze({
                handled: false,
                accepted: false,
                removedKeys: Object.freeze([]),
                removeErrors: Object.freeze([]),
            })

        const userKey = userKeyOf(reaction)
        const arrival = ++arrivals
        const arrived = trackUser(userKey)
        arrived.arrivals.set(selected.key, arrival)
        // Fluxer sends no event for a removal that found no reaction. The user adding this option now shows that such a
        // removal left its expected echo behind, which would otherwise hide the user's own removal later
        const echoKey = reactionEchoKey(reaction.channelId, reaction.id, reaction.userId, reaction.emoji)
        const removals = arrived.unconfirmed.get(selected.key)
        arrived.unconfirmed.delete(selected.key)
        if (removals !== undefined && echoKey !== undefined)
            for (let left = removals.expected - Math.max(removals.received, removals.consumed); left > 0; left--)
                echoSuppressor.consume(echoKey)

        return await enqueueForUser(userKey, async () => {
            const user = trackUser(userKey)
            const removedKeys: string[] = []
            const removeErrors: E[] = []

            const deny = async (): Promise<ReactionRadioOutcome<E>> => {
                const removed = await removeReaction(reaction, eventEmoji(reaction.emoji))
                if (removed.isErr()) {
                    removeErrors.push(removed.error)
                    if (user.active !== undefined) addSpelling(user.active, selected.key, eventEmoji(reaction.emoji))
                } else removedKeys.push(selected.key)
                return Object.freeze({
                    handled: true,
                    accepted: false,
                    selectedKey: selected.key,
                    selectedValue: selected.value,
                    removedKeys: Object.freeze(removedKeys),
                    removeErrors: Object.freeze(removeErrors),
                })
            }
            if (options.canSelect !== undefined) {
                let allowed: boolean
                try {
                    allowed = await options.canSelect(reaction, selected)
                } catch (error) {
                    // An undecided selection is not accepted, so it must not stay next to the current one
                    return await cleanUpAfterFailure(error, deny)
                }
                if (!allowed) return await deny()
            }

            const known = user.active
            const nextActive: ActiveSpellings = new Map()
            for (const emoji of [...(known?.get(selected.key) ?? []), eventEmoji(reaction.emoji)])
                addSpelling(nextActive, selected.key, emoji)
            for (const other of choices) {
                if (other.key === selected.key) continue
                // A choice the user added after this one is newer, and its own turn removes this one
                if ((user.arrivals.get(other.key) ?? 0) > arrival) continue
                const spellings = known === undefined ? possibleSpellings(other.emoji) : known.get(other.key)
                if (spellings === undefined) continue
                let failed = false
                for (const emoji of spellings) {
                    const removed = await removeReaction(
                        reaction,
                        emoji,
                        known === undefined ? unconfirmedRemovals(user, other.key) : undefined,
                    )
                    if (removed.isOk()) continue
                    failed = true
                    removeErrors.push(removed.error)
                    addSpelling(nextActive, other.key, emoji)
                }
                if (!failed) removedKeys.push(other.key)
            }
            user.active = nextActive

            if (options.onSelect !== undefined) await options.onSelect(reaction, selected)

            return Object.freeze({
                handled: true,
                accepted: true,
                selectedKey: selected.key,
                selectedValue: selected.value,
                removedKeys: Object.freeze(removedKeys),
                removeErrors: Object.freeze(removeErrors),
            })
        })
    }

    const handleBatch = (batch: MessageReactionBatch): Promise<readonly ReactionRadioOutcome<E>[]> =>
        handleEachEntry(batch, handle)

    const handleRemove = async (reaction: MessageReaction): Promise<void> => {
        const matched = matchReactionChoice(reaction)
        if (matched === undefined) return
        const userKey = userKeyOf(reaction)
        const removals = trackedUsers.get(userKey)?.unconfirmed.get(matched.key)
        if (removals !== undefined) removals.received++
        await enqueueForUser(userKey, async () => {
            const active = trackedUsers.get(userKey)?.active
            const left = active
                ?.get(matched.key)
                ?.filter((emoji) => reaction.emoji.id === undefined && emojiName(emoji) !== reaction.emoji.name)
            if (left === undefined) return
            if (left.length > 0) active!.set(matched.key, left)
            else active!.delete(matched.key)
        })
    }

    const isSelfEcho = (reaction: MessageReaction): boolean => {
        const key = reactionEchoKey(reaction.channelId, reaction.id, reaction.userId, reaction.emoji)
        if (key === undefined || !echoSuppressor.consume(key)) return false
        const optionKey = reactions.key(reaction.emoji)
        const removals =
            optionKey === undefined ? undefined : trackedUsers.get(userKeyOf(reaction))?.unconfirmed.get(optionKey)
        if (removals !== undefined) removals.consumed++
        return true
    }

    const attach = (eventClient?: ReactionEventClient): ReactionControllerHandle => {
        const target = eventClient ?? (isEventClient(options.client) ? options.client : undefined)
        if (target === undefined)
            throw new ConfigurationError("configuration", "Attach requires a client that provides client.on")
        return attachReactionController(target, handle, handleBatch, handleRemove)
    }

    return Object.freeze({ echoSuppressor, handle, handleBatch, handleRemove, isSelfEcho, attach })
}
