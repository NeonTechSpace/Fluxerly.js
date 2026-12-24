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
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as EffectResult from "effect/Result"
import type * as Scope from "effect/Scope"
import { err, errAsync, ok, ResultAsync, type Result } from "neverthrow"
import { EmbedBuilder, MessageBuilder } from "#sdk/builders"
import type { OperationSignal, RequestOptions } from "#sdk/client"
import type { Embed, EmbedInput } from "#sdk/embeds"
import { errors } from "#sdk/error-tools"
import { ApplicationError, CancelledError, ClientClosedError, ConfigurationError, SdkDefect } from "#sdk/errors"
import type { EventContext } from "#sdk/events"
import { fromExit } from "#sdk/internal/binding/execute"
import { inputId, integerInRange, record } from "#sdk/internal/decode/primitives"
import { parseEmbedColor } from "#sdk/internal/embed-input"
import { keepConvertedFailures, mapFailureCause } from "#sdk/internal/effect-failures"
import { throwIfErr } from "#sdk/internal/failures"
import { joinPanelQueue, type PanelTurn } from "#sdk/internal/panel-queue"
import {
    actionBar,
    handleEach,
    radioMachine,
    learnOnce,
    type RadioDriver,
    type RadioPick,
    type ReactionDriver,
} from "#sdk/internal/reaction-controllers"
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
    /**
     * Load the previously saved panel message ID, returning null or undefined when none is stored.
     * Read the storage inside this callback, because an ID read before the call misses what an overlapping sync saved
     */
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
 * reactions, satisfied by Fluxerly's default Client
 *
 * @category Messages
 */
export interface ReactionModerationClient<E = unknown> {
    /** Reaction operations */
    readonly messages: {
        /**
         * Optional reader that tells a reaction radio whether a user has one reaction. With it, the radio removes only
         * reactions that are there and notices when a pick was lost. Without it, the radio removes every other option of a
         * user it does not know yet
         */
        fetchHasReaction?(
            message: MessageReference,
            emoji: ReactionEmojiInput,
            userId: string,
            options?: RequestOptions & { readonly signal?: OperationSignal },
        ): PanelAsyncOutcome<boolean, E>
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
 * Minimal Effect client interface required by {@link createReactionActionBarEffect} and {@link createReactionRadioEffect},
 * satisfied by Fluxerly's Effect Client
 *
 * @category Messages
 */
export interface ReactionModerationEffectClient<E = unknown> {
    /** Reaction operations */
    readonly messages: {
        /**
         * Optional reader that tells a reaction radio whether a user has one reaction. With it, the radio removes only
         * reactions that are there and notices when a pick was lost. Without it, the radio removes every other option of a
         * user it does not know yet
         */
        fetchHasReaction?(
            message: MessageReference,
            emoji: ReactionEmojiInput,
            userId: string,
            options?: RequestOptions,
        ): Effect.Effect<boolean, E>
        /** Remove one user's reaction for one emoji */
        removeUserReaction(
            message: MessageReference,
            emoji: ReactionEmojiInput,
            userId: string,
            options?: ReactionRequestOptions,
        ): Effect.Effect<void, E>
    }
    /** Optional user cache reader used to ignore the bot's own reactions */
    readonly users?: {
        /** Return the bot's READY account snapshot when available */
        getSelf?(): Effect.Effect<Pick<SelfUser, "id"> | undefined>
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
 * Minimal event-subscription handle returned by the Effect client's `on`
 *
 * @category Events and collectors
 */
export interface ReactionSubscriptionEffectHandle {
    /** Stop receiving events on this subscription and interrupt its handlers, without waiting for them */
    close(): Effect.Effect<void>
}

/**
 * Minimal Effect event client accepted by `attach` on {@link ReactionActionBarEffect} and {@link ReactionRadioEffect}
 *
 * @category Events and collectors
 */
export interface ReactionEventEffectClient {
    /** Subscribe to single reaction additions in the current Scope */
    on<E, R>(
        event: "messageReactionAdd",
        handler: (reaction: MessageReaction) => Effect.Effect<unknown, E, R>,
    ): Effect.Effect<ReactionSubscriptionEffectHandle, never, R | Scope.Scope>
    /** Subscribe to batched reaction additions in the current Scope */
    on<E, R>(
        event: "messageReactionAddMany",
        handler: (batch: MessageReactionBatch) => Effect.Effect<unknown, E, R>,
    ): Effect.Effect<ReactionSubscriptionEffectHandle, never, R | Scope.Scope>
    /** Subscribe to single reaction removals in the current Scope */
    on<E, R>(
        event: "messageReactionRemove",
        handler: (reaction: MessageReaction) => Effect.Effect<unknown, E, R>,
    ): Effect.Effect<ReactionSubscriptionEffectHandle, never, R | Scope.Scope>
}

/**
 * Handle returned by `attach` on {@link ReactionActionBarEffect} and {@link ReactionRadioEffect}. Closing the Scope that
 * ran `attach` closes the subscriptions too, and also waits for their handlers to clean up
 *
 * @category Events and collectors
 */
export interface ReactionControllerEffectHandle {
    /** Close all reaction subscriptions created by `attach` and interrupt their handlers, without waiting for them */
    close(): Effect.Effect<void>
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
     * Callback invoked when a non-bot user adds a matching reaction. When it throws, rejects or returns an Err result, the
     * reaction is still removed, so the user can try again, and `handle` then rejects with the callback's error
     */
    readonly run: (reaction: MessageReaction) => PromiseLike<void> | void
}

/**
 * One emoji-to-Effect binding for {@link createReactionActionBarEffect}
 *
 * @category Messages
 */
export interface ReactionEffectAction<E = never, R = never> {
    /** Emoji that triggers this action, matched with `reactions.matches` */
    readonly emoji: ReactionEmojiInput
    /**
     * Effect run when a non-bot user adds a matching reaction, with its success value discarded. When it fails or dies,
     * the reaction is still removed, so the user can try again, and `handle` then fails with the original Cause
     */
    readonly run: (reaction: MessageReaction) => Effect.Effect<unknown, E, R>
}

/**
 * Actions accepted by {@link createReactionActionBarEffect}, as an array of `{ emoji, run }` entries or a record mapping
 * emoji strings to callbacks
 *
 * @category Messages
 */
export type ReactionEffectActions =
    | readonly ReactionEffectAction<unknown, unknown>[]
    | Readonly<Record<string, ReactionEffectAction<unknown, unknown>["run"]>>

/**
 * The Effects that the actions in A return, which carry every failure and service an action bar can have
 *
 * @category Messages
 */
export type ReactionEffectActionResult<A extends ReactionEffectActions> = A extends readonly {
    /** Callback of one listed action, whose returned Effect is taken */
    readonly run: (reaction: MessageReaction) => infer Run
}[]
    ? Run
    : A extends Readonly<Record<string, (reaction: MessageReaction) => infer Run>>
      ? Run
      : never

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
 * Options for {@link createReactionActionBarEffect}
 *
 * @category Options
 */
export interface ReactionActionBarEffectOptions<
    E = unknown,
    A extends ReactionEffectActions = ReactionEffectActions,
    HookError = never,
    HookServices = never,
> extends Omit<ReactionActionBarOptions<E>, "client" | "actions" | "onRemoveError"> {
    /** Client used to remove acting users' reactions after they click */
    readonly client: ReactionModerationEffectClient<E>
    /** Emoji actions as an array of `{ emoji, run }` entries or a record mapping emoji strings to callbacks */
    readonly actions: A
    /** Optional Effect run when removing the acting user's reaction fails */
    readonly onRemoveError?: (error: E, reaction: MessageReaction) => Effect.Effect<unknown, HookError, HookServices>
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
 * Reaction action bar controller returned by {@link createReactionActionBarEffect}. CallbackError and Services hold what
 * its actions and hooks can fail with and need
 *
 * @category Messages
 */
export interface ReactionActionBarEffect<E = unknown, CallbackError = never, Services = never> {
    /** Echo suppressor populated before every bot-initiated reaction removal */
    readonly echoSuppressor: EchoSuppressor
    /** Process one `messageReactionAdd` observation, failing with the action's Cause after removing the reaction */
    handle(reaction: MessageReaction): Effect.Effect<ReactionActionOutcome<E>, CallbackError, Services>
    /**
     * Process every entry in a `messageReactionAddMany` batch in order. Entries after a failed one still run, and the
     * Effect then fails with the Causes of all failed entries
     */
    handleBatch(
        batch: MessageReactionBatch,
    ): Effect.Effect<readonly ReactionActionOutcome<E>[], CallbackError, Services>
    /** Return true and consume the echo token when a `messageReactionRemove` event was caused by this action bar */
    isSelfEcho(reaction: MessageReaction): boolean
    /**
     * Subscribe to `messageReactionAdd` and `messageReactionAddMany` in the current Scope, on an Effect Client or
     * compatible event source. Handlers run with the services of this Effect, and a failed one is reported to the client's
     * `onError` hook or its log like any other event handler. Without an event source, the Effect dies with ConfigurationError
     */
    attach(
        client?: ReactionEventEffectClient,
    ): Effect.Effect<ReactionControllerEffectHandle, never, Services | Scope.Scope>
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
 * Why {@link ReactionRadioOptions.onDeselect} runs.
 * With `removed`, the choice that counted last is gone from the message and no newer one replaced it, whoever removed it.
 * With `lost`, a new pick was gone before it counted, and a removal that the radio had already sent for the same emoji can
 * be the reason. A bot can use it to ask the user to pick again
 *
 * @category Messages
 */
export type ReactionDeselectReason = "removed" | "lost"

/**
 * Normalized choice descriptor passed to {@link ReactionRadioOptions.canSelect}, {@link ReactionRadioOptions.onSelect}
 * and {@link ReactionRadioOptions.onDeselect}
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
    /** Client used to read and remove conflicting or rejected user reactions */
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
     * A throw, rejection or returned Err result does the same, and `handle` then rejects with that error.
     * It does not run for a pick that is already gone from the message
     */
    readonly canSelect?: (
        reaction: MessageReaction,
        selection: ReactionRadioSelection,
    ) => PromiseLike<boolean> | boolean
    /**
     * Optional callback invoked after an accepted selection clears conflicting reactions.
     * It replaces the user's earlier choice, so a bot that gives a role here also takes the roles of the other options
     */
    readonly onSelect?: (reaction: MessageReaction, selection: ReactionRadioSelection) => PromiseLike<void> | void
    /**
     * Optional callback invoked when a choice stops counting without a newer one, so a bot takes back here what it gave in
     * `onSelect`. Callbacks for one user on one message never overlap and follow the state of the message, so doing both
     * here keeps a role in step with the reactions, which a separate `messageReactionRemove` handler cannot guarantee.
     * It needs `attach`, or `handleRemove` with its event context for every removal event.
     * The reaction names the user and message and can hold another emoji, so read the choice from `selection`, and take
     * back only what belongs to it, because another choice of the user can still count.
     * It also runs for a reaction from before the radio was created, because the bot may have acted on it back then.
     * Clearing all reactions, or all of one emoji, sends other events that the radio does not follow
     */
    readonly onDeselect?: (
        reaction: MessageReaction,
        selection: ReactionRadioSelection,
        reason: ReactionDeselectReason,
    ) => PromiseLike<void> | void
    /** Optional callback invoked when removing a reaction fails */
    readonly onRemoveError?: (error: E, reaction: MessageReaction, emoji: ReactionEmojiInput) => void
}

/**
 * Options for {@link createReactionRadioEffect}. Each callback keeps the failures and services of its own Effect
 *
 * @category Options
 */
export interface ReactionRadioEffectOptions<
    E = unknown,
    GuardError = never,
    GuardServices = never,
    SelectError = never,
    SelectServices = never,
    DeselectError = never,
    DeselectServices = never,
    HookError = never,
    HookServices = never,
> extends Omit<ReactionRadioOptions<E>, "client" | "canSelect" | "onSelect" | "onDeselect" | "onRemoveError"> {
    /** Client used to read and remove conflicting or rejected user reactions */
    readonly client: ReactionModerationEffectClient<E>
    /**
     * Optional guard evaluated before accepting a user's selection.
     * Succeeding with false removes the user's newly added reaction with echo suppression and leaves existing choices intact.
     * A failure or defect does the same, and `handle` then fails with that Cause.
     * It does not run for a pick that is already gone from the message
     */
    readonly canSelect?: (
        reaction: MessageReaction,
        selection: ReactionRadioSelection,
    ) => Effect.Effect<boolean, GuardError, GuardServices>
    /**
     * Optional Effect run after an accepted selection clears conflicting reactions.
     * It replaces the user's earlier choice, so a bot that gives a role here also takes the roles of the other options
     */
    readonly onSelect?: (
        reaction: MessageReaction,
        selection: ReactionRadioSelection,
    ) => Effect.Effect<unknown, SelectError, SelectServices>
    /**
     * Optional Effect run when a choice stops counting without a newer one, so a bot takes back here what it gave in
     * `onSelect`. Callbacks for one user on one message never overlap and follow the state of the message, so doing both
     * here keeps a role in step with the reactions, which a separate `messageReactionRemove` handler cannot guarantee.
     * It needs `attach`, or `handleRemove` with its event context for every removal event.
     * The reaction names the user and message and can hold another emoji, so read the choice from `selection`, and take
     * back only what belongs to it, because another choice of the user can still count.
     * It also runs for a reaction from before the radio was created, because the bot may have acted on it back then.
     * Clearing all reactions, or all of one emoji, sends other events that the radio does not follow
     */
    readonly onDeselect?: (
        reaction: MessageReaction,
        selection: ReactionRadioSelection,
        reason: ReactionDeselectReason,
    ) => Effect.Effect<unknown, DeselectError, DeselectServices>
    /** Optional Effect run when removing a reaction fails */
    readonly onRemoveError?: (
        error: E,
        reaction: MessageReaction,
        emoji: ReactionEmojiInput,
    ) => Effect.Effect<unknown, HookError, HookServices>
}

/**
 * Result of handling one reaction addition in {@link ReactionRadio.handle}
 *
 * @category Messages
 */
export interface ReactionRadioOutcome<E = unknown> {
    /** Whether the reaction matched one of this radio's options */
    readonly handled: boolean
    /** Whether the selection counts, because `canSelect` accepted it and its reaction was still on the message */
    readonly accepted: boolean
    /**
     * Set when the reaction was gone from the message before the pick counted, so `onSelect` did not run.
     * The value `withdrawn` means that the user took it back or that a newer pick cleared it, and `lost` that a removal
     * the radio had already sent for the same emoji can have taken it
     */
    readonly skipped?: "withdrawn" | "lost"
    /** Canonical key of the matched option when handled */
    readonly selectedKey?: string
    /** Application value of the matched option when handled */
    readonly selectedValue?: string
    /**
     * Canonical keys of reactions removed successfully (conflicting options when accepted, or the new reaction when
     * denied). An option the user did not have is left out when the client can read reactions
     */
    readonly removedKeys: readonly string[]
    /** Errors reported by `removeUserReaction` calls, if any */
    readonly removeErrors: readonly E[]
}

/**
 * The part of an EventContext that a reaction radio reads: The number that orders events by arrival
 *
 * @category Events and collectors
 */
export type ReactionEventContext = Pick<EventContext, "receipt">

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
     * this first reads which other options they have, with one request each, and removes only those. It also covers the
     * spelling without U+FE0F that earlier SDK versions added. When a read fails or the client has no `fetchHasReaction`,
     * it removes the option without knowing
     *
     * An option that the same user adds while this call is still removing others is newer and stays. A removal that is
     * already on its way to Fluxer can still take a reaction that the user adds again in that moment, and no bot can
     * prevent or undo that. The radio then reads the message before that pick counts, so the earlier choice stays, onSelect
     * does not run and the loss shows as `skipped: "lost"`, in `onDeselect` and as a removal for which isSelfEcho returns false.
     * Without `fetchHasReaction`, the pick counts until its removal event arrives, and `onDeselect` then runs with `removed`
     *
     * The parameters are those of an event handler, so `client.on("messageReactionAdd", radio.handle)` passes all of them.
     * The context tells which event came first when an addition and a removal reach the radio in another order, as slow
     * handlers can cause. Without it, the order of the calls counts, and a late `handleRemove` cancels a newer pick of the
     * same emoji. The signal is not used
     */
    handle(
        reaction: MessageReaction,
        signal?: AbortSignal,
        context?: ReactionEventContext,
    ): Promise<ReactionRadioOutcome<E>>
    /**
     * Process every entry in a `messageReactionAddMany` batch in order. Entries after a failed one still run, and the
     * call then rejects with that error, or with an AggregateError when several failed. Pass the context as for `handle`
     */
    handleBatch(
        batch: MessageReactionBatch,
        signal?: AbortSignal,
        context?: ReactionEventContext,
    ): Promise<readonly ReactionRadioOutcome<E>[]>
    /**
     * Process one `messageReactionRemove` observation to prune tracked user selections. Resolves after the `onDeselect`
     * callbacks that the removal causes, and rejects with an error one of them throws. Pass the context as for `handle`
     */
    handleRemove(reaction: MessageReaction, signal?: AbortSignal, context?: ReactionEventContext): Promise<void>
    /**
     * Return true and consume the echo token when a `messageReactionRemove` event was caused by this radio.
     * Call it once per event. The removal of an option that the user added after the radio cleared it returns false
     */
    isSelfEcho(reaction: MessageReaction): boolean
    /**
     * Subscribe to `messageReactionAdd`, `messageReactionAddMany` and `messageReactionRemove` on a default Client or
     * compatible event source. Each event has two subscriptions: One notices every event at once, and the other runs the
     * callbacks one at a time. A failed callback is reported like any other event handler
     */
    attach(client?: ReactionEventClient): ReactionControllerHandle
}

/**
 * Exclusive-choice reaction radio controller returned by {@link createReactionRadioEffect}. CallbackError and Services
 * hold what its callbacks can fail with and need
 *
 * @category Messages
 */
export interface ReactionRadioEffect<E = unknown, CallbackError = never, Services = never> {
    /** Echo suppressor populated before every bot-initiated reaction removal */
    readonly echoSuppressor: EchoSuppressor
    /**
     * Process one `messageReactionAdd` observation as {@link ReactionRadio.handle} does, failing with a callback's Cause.
     * The parameters are those of an event handler. The context tells which event came first when an addition and a
     * removal reach the radio in another order. Without it, the order in which the Effects run counts, and a late
     * `handleRemove` cancels a newer pick of the same emoji
     */
    handle(
        reaction: MessageReaction,
        context?: ReactionEventContext,
    ): Effect.Effect<ReactionRadioOutcome<E>, CallbackError, Services>
    /**
     * Process every entry in a `messageReactionAddMany` batch in order. Entries after a failed one still run, and the
     * Effect then fails with the Causes of all failed entries. Pass the context as for `handle`
     */
    handleBatch(
        batch: MessageReactionBatch,
        context?: ReactionEventContext,
    ): Effect.Effect<readonly ReactionRadioOutcome<E>[], CallbackError, Services>
    /**
     * Process one `messageReactionRemove` observation to prune tracked user selections. Completes after the `onDeselect`
     * Effects that the removal causes, and fails with the Cause of one that fails. Pass the context as for `handle`
     */
    handleRemove(
        reaction: MessageReaction,
        context?: ReactionEventContext,
    ): Effect.Effect<void, CallbackError, Services>
    /**
     * Return true and consume the echo token when a `messageReactionRemove` event was caused by this radio.
     * Call it once per event. The removal of an option that the user added after the radio cleared it returns false
     */
    isSelfEcho(reaction: MessageReaction): boolean
    /**
     * Subscribe to `messageReactionAdd`, `messageReactionAddMany` and `messageReactionRemove` in the current Scope, on an
     * Effect Client or compatible event source. Each event has two subscriptions: One notices every event at once, and the
     * other runs the callbacks one at a time with the services of this Effect. A failed callback is reported to the
     * client's `onError` hook or its log like any other event handler. Without an event source, the Effect dies with
     * ConfigurationError
     */
    attach(
        client?: ReactionEventEffectClient,
    ): Effect.Effect<ReactionControllerEffectHandle, never, Services | Scope.Scope>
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

/** Run one panel sync in its turn and end the turn. A signal that aborts while the sync waits starts it at once, to be cancelled */
async function inPanelTurn<T>(
    join: () => PanelTurn,
    signal: OperationSignal | undefined,
    sync: () => Promise<T>,
): Promise<T> {
    const { ready, release } = join()
    const aborted = () => signal?.aborted === true
    let stopWaiting: (() => void) | undefined
    try {
        if (ready !== undefined && signal !== undefined && !aborted())
            await Promise.race([
                ready,
                new Promise<void>((resolve) => {
                    stopWaiting = resolve
                    signal.addEventListener("abort", resolve, { once: true })
                }),
            ])
        if (ready !== undefined && !aborted()) await ready
        return await sync()
    } finally {
        release()
        if (stopWaiting !== undefined) signal?.removeEventListener("abort", stopWaiting)
    }
}

/**
 * Idempotently synchronize a persistent panel message by editing an existing stored message, re-posting only on
 * confirmed `UNKNOWN_MESSAGE` 404, reconciling uncertain write outcomes via optional history sweep instead of
 * duplicating, persisting the message ID and synchronizing desired reactions.
 * A panel deleted between its edit and its reactions fails with that `UNKNOWN_MESSAGE` error, and the next call posts it again
 *
 * Calls for one channel through the same client run one after another in call order. A call that overlaps the first sync
 * of its panel waits until `saveMessageId` has finished, loads that ID and edits the same message, so the content of the
 * last call stays. Every call keeps its own result, and a failed or cancelled one does not stop those after it. What
 * `loadMessageId` returns tells panels apart, so panels that share a channel each keep their own message. A call waits up
 * to 30 seconds for the one before it. It then goes ahead, so a storage callback that never settles delays the channel once
 * and does not block it, but two syncs that overlap after such a wait can post a new panel twice
 *
 * This order holds within one client. Several clients or processes that sync one panel need a shared lock, or one of them
 * as the owner of the panel. A callback of this sync can sync other panels, but must not wait for a sync of the same channel
 * that started elsewhere after this one, because that sync waits up to 30 seconds for this one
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

    let turn!: PanelTurn

    const loadStoredId = async (): Promise<Result<string | null | undefined, ApplicationError>> => {
        try {
            return ok(await turn.callback(() => options.loadMessageId()))
        } catch (error) {
            return err(new ApplicationError("syncPanel loadMessageId", error))
        }
    }

    const persistMessageId = async (messageId: string): Promise<Result<void, ApplicationError>> => {
        try {
            await turn.callback(() => options.saveMessageId(messageId))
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
        inPanelTurn(
            () => (turn = joinPanelQueue(client.messages, channelId)),
            options.signal,
            async (): Promise<
                Result<SyncPanelResult<M>, EMessage | ESend | CancelledError | ConfigurationError | ApplicationError>
            > => {
                if (options.signal?.aborted) return err(new CancelledError())
                const rawStoredRes = await loadStoredId()
                if (rawStoredRes.isErr()) return err(rawStoredRes.error)
                const rawStoredId = rawStoredRes.value
                let storedId = rawStoredId === null || rawStoredId === undefined ? undefined : inputId(rawStoredId)
                if (rawStoredId !== null && rawStoredId !== undefined && storedId === undefined)
                    return err(
                        new ConfigurationError("message", "Stored panel message ID must be a valid decimal string"),
                    )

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
                    if (!errors.isNotFound(editRes.error, "message"))
                        return await tryRecover(editRes.error, storedId, true)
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
            },
        ),
    )
}

/**
 * Effect-native counterpart of {@link syncPanel} for Fluxerly Effect clients.
 * Effects for one channel through the same client run one after another in the order they start, with the same rules for
 * overlapping calls. Interrupting a waiting one gives up its place at once
 *
 * @category Messages
 */
export function syncPanelEffect<M extends MessageCore = Message, EMessage = unknown, ESend = EMessage>(
    client: PanelEffectClient<M, EMessage, ESend>,
    options: Omit<SyncPanelOptions<M>, "signal">,
): Effect.Effect<SyncPanelResult<M>, EMessage | ESend | ConfigurationError | ApplicationError> {
    const syncInTurn = (
        turn: PanelTurn,
        { channelId, historyLimit }: ReturnType<typeof validateSyncPanelOptions>,
        { sendInput, editInput }: ReturnType<typeof toSendAndEditInputs>,
    ) =>
        Effect.gen(function* () {
            const reqOptions: RequestOptions = options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }

            const loadStoredId = () =>
                Effect.tryPromise({
                    try: () => Promise.resolve().then(() => turn.callback(() => options.loadMessageId())),
                    catch: (error) => new ApplicationError("syncPanelEffect loadMessageId", error),
                })

            const persistMessageId = (messageId: string) =>
                Effect.tryPromise({
                    try: () => Promise.resolve().then(() => turn.callback(() => options.saveMessageId(messageId))),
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
                    if (options.matchUncertain === undefined || client.messages.fetchHistory === undefined)
                        return undefined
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
                            winning = yield* client.messages.edit(
                                { channelId, id: recovered.id },
                                editInput,
                                reqOptions,
                            )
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
    return Effect.suspend(() => {
        let checked: ReturnType<typeof validateSyncPanelOptions>
        let inputs: ReturnType<typeof toSendAndEditInputs>
        try {
            checked = validateSyncPanelOptions(options)
            inputs = toSendAndEditInputs(options.desired)
        } catch (error) {
            if (error instanceof ConfigurationError) return Effect.fail(error)
            throw error
        }
        return Effect.acquireUseRelease(
            Effect.sync(() => joinPanelQueue(client.messages, checked.channelId)),
            (turn) => {
                const { ready } = turn
                const sync = syncInTurn(turn, checked, inputs)
                return ready === undefined
                    ? sync
                    : Effect.andThen(
                          Effect.promise(() => ready),
                          sync,
                      )
            },
            (turn) => Effect.sync(turn.release),
        )
    })
}

function isEventClient<T extends ReactionEventClient | ReactionEventEffectClient>(value: unknown): value is T {
    return typeof value === "object" && value !== null && typeof (value as { on?: unknown }).on === "function"
}

const missingEventClient = () =>
    new ConfigurationError("configuration", "Attach requires a client that provides client.on")

/** Open every subscription of a controller, or none of them, under one handle */
function attachSubscriptions(open: readonly (() => ReactionSubscriptionHandle)[]): ReactionControllerHandle {
    const subs: ReactionSubscriptionHandle[] = []
    try {
        for (const subscribe of open) subs.push(subscribe())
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

/** Open every subscription of a controller in the current Scope, or none of them, under one handle */
function attachSubscriptionsEffect<R>(
    open: readonly Effect.Effect<ReactionSubscriptionEffectHandle, never, R | Scope.Scope>[],
): Effect.Effect<ReactionControllerEffectHandle, never, R | Scope.Scope> {
    return Effect.suspend(() => {
        const subs: ReactionSubscriptionEffectHandle[] = []
        const close = () => Effect.suspend(() => Effect.forEach(subs, (sub) => sub.close(), { discard: true }))
        return Effect.forEach(open, (subscribe) => Effect.map(subscribe, (sub) => void subs.push(sub)), {
            discard: true,
        }).pipe(
            Effect.onExit((exit) => (Exit.isFailure(exit) ? close() : Effect.void)),
            Effect.as(Object.freeze({ close })),
        )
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

/** Run a default-API callback or client call, keeping a thrown, rejected or returned error unchanged */
const callApplication = <A>(run: () => PromiseLike<A> | A): Effect.Effect<A, unknown> =>
    // @effect-diagnostics-next-line unknownInEffectCatch:off
    Effect.tryPromise({
        try: async () => {
            const value = await run()
            throwIfErr(value)
            return value
        },
        catch: (error) => error,
    })

/** Run a default-API client call, whose own failure is a value rather than a thrown error */
const callClient = <A, E>(run: () => PanelAsyncOutcome<A, E>): Effect.Effect<EffectResult.Result<A, E>, unknown> =>
    // @effect-diagnostics-next-line unknownInEffectCatch:off
    Effect.tryPromise({ try: async () => resolveOutcome(run()), catch: (error) => error }).pipe(
        Effect.map((result) => (result.isOk() ? EffectResult.succeed(result.value) : EffectResult.fail(result.error))),
    )

/** The error a default-API call rejects with: The original one, or an AggregateError for a callback and its cleanup */
function controllerError(cause: Cause.Cause<unknown>): unknown {
    const values = cause.reasons.flatMap((reason) =>
        reason._tag === "Fail" ? [reason.error] : reason._tag === "Die" ? [reason.defect] : [],
    )
    if (values.length > 1)
        return new AggregateError(values, "A reaction callback failed, and so did removing the reaction")
    return values.length === 1 ? values[0] : Cause.squash(cause)
}

async function runController<A>(work: Effect.Effect<A, unknown>): Promise<A> {
    const exit = await Effect.runPromiseExit(work)
    if (Exit.isSuccess(exit)) return exit.value
    throw controllerError(exit.cause)
}

async function runControllerBatch<A>(
    work: Effect.Effect<{ readonly results: readonly A[]; readonly causes: readonly Cause.Cause<unknown>[] }, unknown>,
): Promise<readonly A[]> {
    const { results, causes } = await runController(work)
    if (causes.length === 1) throw controllerError(causes[0]!)
    if (causes.length > 1)
        throw new AggregateError(causes.map(controllerError), "Several reactions in one batch failed")
    return results
}

const failBatch = <A, E>(batch: {
    readonly results: readonly A[]
    readonly causes: readonly Cause.Cause<E>[]
}): Effect.Effect<readonly A[], E> =>
    batch.causes.length === 0
        ? Effect.succeed(batch.results)
        : Effect.failCause(Cause.fromReasons(batch.causes.flatMap((cause) => cause.reasons)))

function defaultDriver<E>(
    options: Pick<ReactionRadioOptions<E>, "client" | "botUserId" | "onRemoveError">,
): ReactionDriver<E, unknown, never> {
    const { client, onRemoveError } = options
    return {
        // @effect-diagnostics-next-line unknownInEffectCatch:off
        self: Effect.try({
            try: () => options.botUserId ?? client.users?.getSelf?.()?.id,
            catch: (error) => error,
        }),
        remove: (reaction, emoji) =>
            callClient(() =>
                client.messages.removeUserReaction(
                    { channelId: reaction.channelId, id: reaction.id },
                    emoji,
                    reaction.userId,
                ),
            ),
        onRemoveError:
            onRemoveError === undefined
                ? undefined
                : (error, reaction, emoji) =>
                      // @effect-diagnostics-next-line unknownInEffectCatch:off
                      Effect.try({ try: () => onRemoveError(error, reaction, emoji), catch: (fault) => fault }),
    }
}

function effectDriver<E, EC, R>(options: {
    readonly client: ReactionModerationEffectClient<E>
    readonly botUserId?: string
    readonly onRemoveError?: (
        error: E,
        reaction: MessageReaction,
        emoji: ReactionEmojiInput,
    ) => Effect.Effect<unknown, EC, R>
}): ReactionDriver<E, EC, R> {
    const { client, botUserId, onRemoveError } = options
    return {
        self:
            botUserId !== undefined
                ? Effect.succeed(botUserId)
                : Effect.suspend(() =>
                      client.users?.getSelf === undefined
                          ? Effect.succeed(undefined)
                          : Effect.map(client.users.getSelf(), (self) => self?.id),
                  ),
        remove: (reaction, emoji) =>
            Effect.result(
                client.messages.removeUserReaction(
                    { channelId: reaction.channelId, id: reaction.id },
                    emoji,
                    reaction.userId,
                ),
            ),
        onRemoveError:
            onRemoveError === undefined
                ? undefined
                : (error, reaction, emoji) => Effect.suspend(() => onRemoveError(error, reaction, emoji)),
    }
}

const reactionEcho = (reaction: MessageReaction, emoji: ReactionEmojiInput) =>
    reactionEchoKey(reaction.channelId, reaction.id, reaction.userId, emoji)

/** Validate the message and bot filters that every reaction controller accepts */
function parseControllerFilter(
    name: string,
    options: { readonly channelId?: string; readonly messageId?: string; readonly botUserId?: string },
) {
    const channelId = options.channelId === undefined ? undefined : inputId(options.channelId)
    if (options.channelId !== undefined && channelId === undefined)
        throw new ConfigurationError("channelId", `${name} channelId must be a valid decimal string`)
    const messageId = options.messageId === undefined ? undefined : inputId(options.messageId)
    if (options.messageId !== undefined && messageId === undefined)
        throw new ConfigurationError("message", `${name} messageId must be a valid decimal string`)
    if (options.botUserId !== undefined && inputId(options.botUserId) === undefined)
        throw new ConfigurationError("configuration", `${name} botUserId must be a valid decimal string`)
    return { channelId, messageId }
}

/** Validate the actions of either API and list them with their canonical keys */
function parseActions<Run extends (reaction: MessageReaction) => unknown>(
    actions: readonly { readonly emoji: ReactionEmojiInput; readonly run: Run }[] | Readonly<Record<string, Run>>,
): readonly { readonly key: string; readonly emoji: ReactionEmojiInput; readonly run: Run }[] {
    if (!Array.isArray(actions) && !record(actions))
        throw new ConfigurationError(
            "configuration",
            "Reaction action bar actions must be an array or an emoji-to-callback record",
        )
    const listed: readonly { readonly emoji: ReactionEmojiInput; readonly run: Run }[] = Array.isArray(actions)
        ? actions
        : Object.entries(actions as Readonly<Record<string, Run>>).map(([emoji, run]) => ({ emoji, run }))
    if (listed.length === 0)
        throw new ConfigurationError("configuration", "Reaction action bar must define at least one action")
    const seen = new Set<string>()
    return listed.map((action) => {
        if (!record(action) || typeof action.run !== "function")
            throw new ConfigurationError("handler", "Each reaction action must provide an emoji and a run function")
        const normalized = normalizeReactionEntry(action.emoji)
        if (seen.has(normalized.key))
            throw new ConfigurationError("emoji", "Reaction action bar must not declare duplicate emojis")
        seen.add(normalized.key)
        return { key: normalized.key, emoji: normalized.emoji, run: action.run }
    })
}

/**
 * Create a reaction action bar controller that maps normalized emojis to callbacks and removes acting users'
 * reactions with automatic self-echo suppression
 *
 * @category Messages
 */
export function createReactionActionBar<E = unknown>(options: ReactionActionBarOptions<E>): ReactionActionBar<E> {
    if (!record(options)) throw new ConfigurationError("configuration", "Reaction action bar options must be an object")
    const filter = parseControllerFilter("Reaction action bar", options)
    const actions = parseActions(options.actions)
    const { onRemoveError } = options
    const echoSuppressor = options.echoSuppressor ?? createEchoSuppressor()
    const act = actionBar<E, unknown, never>({
        driver: defaultDriver({
            client: options.client,
            ...(options.botUserId === undefined ? {} : { botUserId: options.botUserId }),
            ...(onRemoveError === undefined ? {} : { onRemoveError }),
        }),
        filter,
        echoes: echoSuppressor,
        echoKeyOf: reactionEcho,
        removeReaction: options.removeReaction !== false,
        actions: actions.map(({ key, emoji, run }) => ({
            key,
            emoji,
            run: (reaction: MessageReaction) => callApplication(() => run(reaction)),
        })),
    })
    const handle = (reaction: MessageReaction) => runController(act(reaction))
    const handleBatch = (batch: MessageReactionBatch) =>
        runControllerBatch(Effect.suspend(() => handleEach(expandBatchEntries(batch), act)))
    return Object.freeze({
        echoSuppressor,
        handle,
        handleBatch,
        isSelfEcho: (reaction: MessageReaction): boolean => {
            const key = reactionEcho(reaction, reaction.emoji)
            return key !== undefined && echoSuppressor.consume(key)
        },
        attach: (eventClient?: ReactionEventClient): ReactionControllerHandle => {
            const target =
                eventClient ?? (isEventClient<ReactionEventClient>(options.client) ? options.client : undefined)
            if (target === undefined) throw missingEventClient()
            return attachSubscriptions([
                () => target.on("messageReactionAdd", handle),
                () => target.on("messageReactionAddMany", handleBatch),
            ])
        },
    })
}

/**
 * Effect-native counterpart of {@link createReactionActionBar}. Each action returns an Effect, whose failures and
 * services stay in the types of `handle` and `attach`. Invalid options throw ConfigurationError.
 * Interrupting `handle` interrupts the running action and leaves the reaction in place
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import type { Client } from "@neontechspace/fluxerly/effect"
 * import { createReactionActionBarEffect } from "@neontechspace/fluxerly/panels"
 *
 * export const ticketBar = <E, R>(
 *     client: Client,
 *     messageId: string,
 *     openTicket: (userId: string) => Effect.Effect<void, E, R>,
 * ) =>
 *     createReactionActionBarEffect({
 *         client,
 *         messageId,
 *         actions: { "🎫": (reaction) => openTicket(reaction.userId) },
 *     }).attach(client)
 * ```
 *
 * @category Messages
 */
export function createReactionActionBarEffect<
    E = unknown,
    const A extends ReactionEffectActions = ReactionEffectActions,
    HookError = never,
    HookServices = never,
>(
    options: ReactionActionBarEffectOptions<E, A, HookError, HookServices>,
): ReactionActionBarEffect<
    E,
    Effect.Error<ReactionEffectActionResult<A>> | HookError,
    Effect.Services<ReactionEffectActionResult<A>> | HookServices
> {
    if (!record(options)) throw new ConfigurationError("configuration", "Reaction action bar options must be an object")
    type Failure = Effect.Error<ReactionEffectActionResult<A>> | HookError
    type Services = Effect.Services<ReactionEffectActionResult<A>> | HookServices
    const filter = parseControllerFilter("Reaction action bar", options)
    const actions = parseActions(
        options.actions as Readonly<
            Record<string, (reaction: MessageReaction) => Effect.Effect<unknown, Failure, Services>>
        >,
    )
    const echoSuppressor = options.echoSuppressor ?? createEchoSuppressor()
    const { client, botUserId, onRemoveError } = options
    const handle = actionBar<E, Failure, Services>({
        driver: effectDriver<E, Failure, Services>({
            client,
            ...(botUserId === undefined ? {} : { botUserId }),
            ...(onRemoveError === undefined ? {} : { onRemoveError }),
        }),
        filter,
        echoes: echoSuppressor,
        echoKeyOf: reactionEcho,
        removeReaction: options.removeReaction !== false,
        actions: actions.map(({ key, emoji, run }) => ({
            key,
            emoji,
            run: (reaction: MessageReaction) => Effect.suspend(() => run(reaction)),
        })),
    })
    const handleBatch = (batch: MessageReactionBatch) =>
        Effect.suspend(() => handleEach(expandBatchEntries(batch), handle)).pipe(Effect.flatMap(failBatch))
    return Object.freeze({
        echoSuppressor,
        handle,
        handleBatch,
        isSelfEcho: (reaction: MessageReaction): boolean => {
            const key = reactionEcho(reaction, reaction.emoji)
            return key !== undefined && echoSuppressor.consume(key)
        },
        attach: (eventClient?: ReactionEventEffectClient) => {
            const target = eventClient ?? (isEventClient<ReactionEventEffectClient>(client) ? client : undefined)
            if (target === undefined) return Effect.die(missingEventClient())
            return attachSubscriptionsEffect([
                target.on("messageReactionAdd", handle),
                target.on("messageReactionAddMany", handleBatch),
            ])
        },
    })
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

/** Validate the choices of a reaction radio */
function parseRadioChoices(
    options: readonly (ReactionEmojiInput | ReactionRadioOption)[],
): readonly ReactionRadioSelection[] {
    if (!Array.isArray(options) || options.length < 2)
        throw new ConfigurationError("emoji", "Reaction radio requires at least two distinct emoji options")
    const choices: ReactionRadioSelection[] = []
    const seen = new Set<string>()
    for (const rawChoice of options) {
        const choice = normalizeRadioOption(rawChoice)
        if (seen.has(choice.key))
            throw new ConfigurationError("emoji", "Reaction radio options must not contain duplicate emojis")
        seen.add(choice.key)
        choices.push(choice)
    }
    return choices
}

/** The arrival number in the EventContext that a Fluxerly client passes to its handlers. Other event sources have none */
function receiptOf(context: unknown): number | undefined {
    const receipt = record(context) ? (context as { readonly receipt?: unknown }).receipt : undefined
    return typeof receipt === "number" ? receipt : undefined
}

/** The shared workings of both radio controllers */
function radioController<E, EC, R>(
    options: { readonly echoSuppressor?: EchoSuppressor } & Parameters<typeof parseControllerFilter>[1],
    choices: readonly ReactionRadioSelection[],
    driver: RadioDriver<E, EC, R>,
) {
    const echoSuppressor = options.echoSuppressor ?? createEchoSuppressor()
    const machine = radioMachine<E, EC, R>({
        driver,
        filter: parseControllerFilter("Reaction radio", options),
        echoes: echoSuppressor,
        echoKeyOf: reactionEcho,
        choices,
    })
    // Every pick of a batch is learned before the first one runs, so an earlier pick leaves a newer one alone
    const learnBatch = (batch: MessageReactionBatch, receipt?: number) =>
        Effect.forEach(expandBatchEntries(batch), (reaction) => machine.learnAdd(reaction, receipt))
    const pickEach = (picks: readonly (RadioPick | undefined)[]) => handleEach(picks, machine.pick)
    return {
        echoSuppressor,
        isSelfEcho: machine.isSelfEcho,
        handle: (reaction: MessageReaction, context?: ReactionEventContext) =>
            Effect.flatMap(machine.learnAdd(reaction, receiptOf(context)), machine.pick),
        handleBatch: (batch: MessageReactionBatch, context?: ReactionEventContext) =>
            Effect.flatMap(learnBatch(batch, receiptOf(context)), pickEach),
        handleRemove: (reaction: MessageReaction, context?: ReactionEventContext) =>
            Effect.flatMap(machine.learnRemove(reaction, receiptOf(context)), (user) =>
                machine.removal(user, reaction),
            ),
        /**
         * The handlers for one attachment. A subscription runs one handler at a time, so while a pick waits for Fluxer
         * the next events wait behind it. The learn handlers belong to subscriptions of their own, which never wait, and
         * tell the radio about each event as it arrives
         */
        subscriptions: () => {
            const adds = learnOnce(machine.learnAdd)
            const batches = learnOnce(learnBatch)
            const removals = learnOnce(machine.learnRemove)
            return {
                learnAdd: adds.ahead,
                learnBatch: batches.ahead,
                learnRemove: removals.ahead,
                add: (reaction: MessageReaction, receipt: number | undefined) =>
                    Effect.flatMap(adds.take(reaction, receipt), machine.pick),
                addMany: (batch: MessageReactionBatch, receipt: number | undefined) =>
                    Effect.flatMap(batches.take(batch, receipt), pickEach),
                remove: (reaction: MessageReaction, receipt: number | undefined) =>
                    Effect.flatMap(removals.take(reaction, receipt), (user) => machine.removal(user, reaction)),
            }
        },
    }
}

/**
 * Create an exclusive-choice reaction radio controller that removes a user's conflicting option reactions whenever
 * they pick a new option, with optional selection guarding and self-echo suppression
 *
 * @example
 * ```ts
 * import type { Client } from "@neontechspace/fluxerly"
 * import { createReactionRadio } from "@neontechspace/fluxerly/panels"
 *
 * export const regionPicker = (client: Client, messageId: string, guildId: string, roles: Record<string, string>) =>
 *     createReactionRadio({
 *         client,
 *         messageId,
 *         options: [
 *             { emoji: "🇪🇺", value: "europe" },
 *             { emoji: "🇺🇸", value: "america" },
 *         ],
 *         onSelect: async ({ userId }, { value }) => {
 *             for (const [region, roleId] of Object.entries(roles)) {
 *                 const change = region === value ? client.members.addRole : client.members.removeRole
 *                 const changed = await change({ guildId, userId }, roleId)
 *                 if (changed.isErr()) throw changed.error
 *             }
 *         },
 *         onDeselect: async ({ userId }, { value }) => {
 *             const removed = await client.members.removeRole({ guildId, userId }, roles[value]!)
 *             if (removed.isErr()) throw removed.error
 *         },
 *     }).attach(client)
 * ```
 *
 * @category Messages
 */
export function createReactionRadio<E = unknown>(options: ReactionRadioOptions<E>): ReactionRadio<E> {
    if (!record(options)) throw new ConfigurationError("configuration", "Reaction radio options must be an object")
    const { client, canSelect, onSelect, onDeselect } = options
    const radio = radioController<E, unknown, never>(options, parseRadioChoices(options.options), {
        ...defaultDriver(options),
        has:
            client.messages.fetchHasReaction === undefined
                ? undefined
                : (reaction, emoji) =>
                      callClient(() =>
                          client.messages.fetchHasReaction!(
                              { channelId: reaction.channelId, id: reaction.id },
                              emoji,
                              reaction.userId,
                          ),
                      ),
        canSelect:
            canSelect === undefined
                ? undefined
                : (reaction, selection) => callApplication(() => canSelect(reaction, selection)),
        onSelect:
            onSelect === undefined
                ? undefined
                : (reaction, selection) => callApplication(() => onSelect(reaction, selection)),
        onDeselect:
            onDeselect === undefined
                ? undefined
                : (reaction, selection, reason) => callApplication(() => onDeselect(reaction, selection, reason)),
    })
    return Object.freeze({
        echoSuppressor: radio.echoSuppressor,
        handle: (reaction: MessageReaction, _signal?: AbortSignal, context?: ReactionEventContext) =>
            runController(radio.handle(reaction, context)),
        handleBatch: (batch: MessageReactionBatch, _signal?: AbortSignal, context?: ReactionEventContext) =>
            runControllerBatch(radio.handleBatch(batch, context)),
        handleRemove: (reaction: MessageReaction, _signal?: AbortSignal, context?: ReactionEventContext) =>
            runController(radio.handleRemove(reaction, context)),
        isSelfEcho: radio.isSelfEcho,
        attach: (eventClient?: ReactionEventClient): ReactionControllerHandle => {
            const target = eventClient ?? (isEventClient<ReactionEventClient>(client) ? client : undefined)
            if (target === undefined) throw missingEventClient()
            const on = radio.subscriptions()
            // The client passes the abort signal and then the event context after the payload
            const run =
                <I, A>(handle: (event: I, receipt: number | undefined) => Effect.Effect<A, unknown>) =>
                (event: I, ...[, context]: unknown[]) =>
                    runController(handle(event, receiptOf(context)))
            return attachSubscriptions([
                () => target.on("messageReactionAdd", run(on.learnAdd)),
                () => target.on("messageReactionAddMany", run(on.learnBatch)),
                () => target.on("messageReactionRemove", run(on.learnRemove)),
                () => target.on("messageReactionAdd", run(on.add)),
                () =>
                    target.on("messageReactionAddMany", (batch, ...[, context]: unknown[]) =>
                        runControllerBatch(on.addMany(batch, receiptOf(context))),
                    ),
                () => target.on("messageReactionRemove", run(on.remove)),
            ])
        },
    })
}

/**
 * Effect-native counterpart of {@link createReactionRadio}. Every callback returns an Effect, whose failures and
 * services stay in the types of `handle`, `handleRemove` and `attach`. Invalid options throw ConfigurationError.
 * Interrupting a call frees the user's place at once. What Fluxer already confirmed stays known, and a removal that was
 * on its way is read again before the option counts
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import type { Client } from "@neontechspace/fluxerly/effect"
 * import { createReactionRadioEffect } from "@neontechspace/fluxerly/panels"
 *
 * export const regionPicker = <E, R>(
 *     client: Client,
 *     messageId: string,
 *     setRegion: (userId: string, region: string) => Effect.Effect<void, E, R>,
 *     clearRegion: (userId: string, region: string) => Effect.Effect<void, E, R>,
 * ) =>
 *     createReactionRadioEffect({
 *         client,
 *         messageId,
 *         options: [
 *             { emoji: "🇪🇺", value: "europe" },
 *             { emoji: "🇺🇸", value: "america" },
 *         ],
 *         onSelect: (reaction, { value }) => setRegion(reaction.userId, value),
 *         onDeselect: (reaction, { value }) => clearRegion(reaction.userId, value),
 *     }).attach(client)
 * ```
 *
 * @category Messages
 */
export function createReactionRadioEffect<
    E = unknown,
    GuardError = never,
    GuardServices = never,
    SelectError = never,
    SelectServices = never,
    DeselectError = never,
    DeselectServices = never,
    HookError = never,
    HookServices = never,
>(
    options: ReactionRadioEffectOptions<
        E,
        GuardError,
        GuardServices,
        SelectError,
        SelectServices,
        DeselectError,
        DeselectServices,
        HookError,
        HookServices
    >,
): ReactionRadioEffect<
    E,
    GuardError | SelectError | DeselectError | HookError,
    GuardServices | SelectServices | DeselectServices | HookServices
> {
    if (!record(options)) throw new ConfigurationError("configuration", "Reaction radio options must be an object")
    type Failure = GuardError | SelectError | DeselectError | HookError
    type Services = GuardServices | SelectServices | DeselectServices | HookServices
    const { client, canSelect, onSelect, onDeselect, botUserId, onRemoveError } = options
    const radio = radioController<E, Failure, Services>(options, parseRadioChoices(options.options), {
        ...effectDriver<E, Failure, Services>({
            client,
            ...(botUserId === undefined ? {} : { botUserId }),
            ...(onRemoveError === undefined ? {} : { onRemoveError }),
        }),
        has:
            client.messages.fetchHasReaction === undefined
                ? undefined
                : (reaction, emoji) =>
                      Effect.result(
                          client.messages.fetchHasReaction!(
                              { channelId: reaction.channelId, id: reaction.id },
                              emoji,
                              reaction.userId,
                          ),
                      ),
        canSelect:
            canSelect === undefined
                ? undefined
                : (reaction, selection) => Effect.suspend(() => canSelect(reaction, selection)),
        onSelect:
            onSelect === undefined
                ? undefined
                : (reaction, selection) => Effect.suspend(() => onSelect(reaction, selection)),
        onDeselect:
            onDeselect === undefined
                ? undefined
                : (reaction, selection, reason) => Effect.suspend(() => onDeselect(reaction, selection, reason)),
    })
    return Object.freeze({
        echoSuppressor: radio.echoSuppressor,
        handle: radio.handle,
        handleBatch: (batch: MessageReactionBatch, context?: ReactionEventContext) =>
            Effect.flatMap(radio.handleBatch(batch, context), failBatch),
        handleRemove: radio.handleRemove,
        isSelfEcho: radio.isSelfEcho,
        attach: (eventClient?: ReactionEventEffectClient) => {
            const target = eventClient ?? (isEventClient<ReactionEventEffectClient>(client) ? client : undefined)
            if (target === undefined) return Effect.die(missingEventClient())
            return Effect.suspend(() => {
                const on = radio.subscriptions()
                const run =
                    <I, A>(handle: (event: I, receipt: number | undefined) => Effect.Effect<A, Failure, Services>) =>
                    (event: I, ...[context]: unknown[]) =>
                        handle(event, receiptOf(context))
                return attachSubscriptionsEffect([
                    target.on("messageReactionAdd", run(on.learnAdd)),
                    target.on("messageReactionAddMany", run(on.learnBatch)),
                    target.on("messageReactionRemove", run(on.learnRemove)),
                    target.on("messageReactionAdd", run(on.add)),
                    target.on(
                        "messageReactionAddMany",
                        run((batch, receipt) => Effect.flatMap(on.addMany(batch, receipt), failBatch)),
                    ),
                    target.on("messageReactionRemove", run(on.remove)),
                ])
            })
        },
    })
}
