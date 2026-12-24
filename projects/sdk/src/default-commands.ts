import type { OperationOptions } from "#sdk/client"
import { readCaller } from "#sdk/internal/defects"
import type {
    CommandCooldownClaim,
    CommandCooldownPer,
    CommandCooldownRequest,
    MemoryCooldownOptions,
    NarrowedCommandContext,
    ParseQuotedOptions,
    PrefixCommandDefinition,
    PrefixCommandGroupDefinition,
    PrefixCommandGroupMetadata,
    PrefixCommandGuardResult,
    PrefixCommandMetadata,
    PrefixCommandParse,
    PrefixCommandParseInput,
    PrefixCommandParseRejection,
    PrefixCommandRejection,
    PrefixCommandRegistrationOptions,
    PrefixCommandUnmatched,
    PrefixCommandParsing,
    PrefixCommandPrefix,
} from "#sdk/commands"
import type {
    CommandArgumentCustom,
    CommandArgumentDescriptor,
    CommandArgumentListOptions,
    CommandArgumentListResult,
    CommandArgumentParseOptions,
    CommandArgumentSchema,
    CommandArgumentValue,
    CommandArgumentValues,
} from "#sdk/command-arguments"
import type {
    AsyncCommandContextHelpOptions,
    AsyncCommandHelpOptions,
    CommandContextHelpOptions,
    CommandHelpOptions,
} from "#sdk/command-help"
import {
    asyncContextHelpOptions,
    commandHelp,
    commandHelpAsync,
    contextHelpOptions,
    sendableHelp,
} from "#sdk/internal/command-help"
import { parseQuotedPrefixCommand } from "#sdk/commands"
import { CancelledError, ConfigurationError } from "#sdk/errors"
import {
    configurationEffect,
    cooldownRequest,
    cooldownSuffix,
    createMemoryCooldownStore,
    snapshotClaimInput,
    dispatchCommand,
    type CooldownAttempt,
    type LocalMemoryCooldownStore,
    PrefixCommandRegistry,
    rejectionReply,
    resolveCooldownStore,
    resolveFeedbackMode,
    routerAdapterKeys,
    routerSubscriptionOptions,
    sameCommandPath,
    settleAroundCommand,
    type SharedRouterAdapterSettings,
    snapshotRouterAdapterSettings,
    snapshotStoredCommand,
    snapshotStoredCommandBatch,
    snapshotStoredGroup,
    validateDispatchTarget,
    checkBotCommandKeys,
    localSetup,
    markQuotedParser,
    registerCallback,
} from "#sdk/internal/commands"
import { operationSignalError } from "#sdk/internal/operation-signal"
import {
    convertCommandArguments,
    parseCommandArgument,
    parseCommandArgumentList,
} from "#sdk/internal/command-arguments"
import { suggestName } from "#sdk/internal/suggest"
import type { SendError } from "#sdk/message-errors"
import type { MessageBuilder } from "#sdk/builders"
import type { Message, MessageCore, MessageInput, ReplyInput } from "#sdk/messages"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { clientServices, type ClientServices } from "#sdk/internal/client-registry"
import { makeReport, messageReference, primaryError, promiseHook, throwIfErr } from "#sdk/internal/failures"
import {
    currentRejectionScope,
    fiberRejectionScope,
    inRejectionScope,
    withRejectionScope,
} from "#sdk/internal/rejection-scope"
import type { ClientLogger } from "#sdk/internal/logging"
import { recordCommandFailure } from "#sdk/internal/events"
import { err, ResultAsync } from "neverthrow"
import type { AskFailure, AskResult } from "#sdk/message-prompt"
import { askerPageOptions, askerTextOptions } from "#sdk/internal/reaction-pages"
import type { ConfirmFailure, ConfirmResult } from "#sdk/reaction-confirm"
import type { PageInput, PaginateFailure, PaginateResult } from "#sdk/reaction-pages"
import type { Client, EventHandlerOptions, FailureReport, Subscription } from "./index.js"
import type { RequestOptions, AskOptions, ConfirmOptions, PaginateOptions } from "./api/default/options.js"

/**
 * Frozen command information copied for a matched message and passed to its guards, middleware and rejection callback.
 * Includes the incoming message and parsed strings, but not converted argument values.
 * Post-parse guards, execution and cooldown-key callbacks receive the extended execution context
 *
 * @category Commands
 */
export interface PrefixCommandContext<out M extends MessageCore = Message> {
    /** Client supplied to `attach`, available for explicit operations. The application remains responsible for connecting and shutting it down */
    readonly client: Client<M>
    /** Incoming frozen message with this client's selected fields. The router does not fetch excluded fields */
    readonly message: M
    /** Prefix that matched this message, such as `!`, `!!` or the bot mention when mentionPrefix is enabled */
    readonly prefix: string
    /** Registered command name, even when the message used an alias or different letter case */
    readonly name: string
    /** Frozen registered names through this command, such as `["admin", "inspect"]`. Absent for root commands and does not imply permission */
    readonly path?: readonly string[]
    /** Parsed string tokens copied to a frozen array, unchanged by subsequent argument conversion */
    readonly args: readonly string[]
    /** Argument text from the parser. The default retains everything after command-name separator whitespace, including trailing whitespace */
    readonly rawArgs: string
    /** Subscription cancellation signal for operations that support it. Cancellation prevents later router callbacks but cannot forcibly stop pending application promises */
    readonly signal: AbortSignal
    /**
     * Reply to the incoming message through the attached client, with this handler's cancellation signal already applied.
     * A string is sent as the reply's content, such as `reply("Pong")`, and a ready MessageBuilder is built automatically.
     * Delegates to `client.messages.reply`, including its validation, deadline, nonce, retry, cache and defect behavior.
     * Cancellation or a lost response can leave the reply posted. An Err does not always mean nothing was sent, and uncertain sends are not replayed.
     * Returning the result from a command callback reports an Err like a thrown error, so `({ reply }) => reply("Pong")` needs no further checks
     */
    readonly reply: (
        input: ReplyInput | MessageBuilder<true> | string,
        options?: Omit<RequestOptions, "signal">,
    ) => ResultAsync<M, SendError | CancelledError | ConfigurationError>
    /**
     * Build help pages from the router that matched this command, for example `({ help, reply }) => reply(help()[0] ?? "No commands")`.
     * Takes the same settings as `router.help`, all optional: The prefix defaults to the one this message used and the
     * page length to 2,000 UTF-16 code units. Nothing is sent. Invalid settings throw ConfigurationError as `router.help` does
     */
    readonly help: (options?: CommandContextHelpOptions) => readonly string[]
    /**
     * Show several pages in this message's channel that the command's author flips with ◀ and ▶ reactions, such as `({ paginate }) => paginate(["First", "Second"])`.
     * Delegates to `client.messages.paginate` with users defaulting to this message's author and this handler's cancellation signal applied, combined with any supplied signal.
     * Pass users to let other people flip, such as `() => true` for anyone. The other options, defaults, permissions, cleanup and failures are those of `client.messages.paginate`.
     * The result settles when listening ends, so the handler stays active until then. Returning it from a command callback reports an Err like a thrown error
     */
    readonly paginate: (
        pages: readonly PageInput[],
        options?: PaginateOptions,
    ) => ResultAsync<PaginateResult<M>, PaginateFailure | CancelledError>
    /**
     * Ask the command's author a question in this channel, for example `ask("Reply with a name")`.
     * Only a direct reply to this prompt counts. The handler stays active until the first answer or timeout
     * (60,000 ms by default). A parser returning undefined ends with reason invalid.
     * Delegates to `client.messages.ask` for sending, matching, cleanup and failures.
     * The handler's cancellation signal is combined with any supplied signal
     */
    readonly ask: <A = string>(
        input: MessageInput | MessageBuilder<true> | string,
        ...args: string extends A ? [options?: AskOptions<A>] : [options: AskOptions<A>]
    ) => ResultAsync<AskResult<M, A>, AskFailure | CancelledError>
    /**
     * Send a confirmation prompt in this message's channel and wait for the command's author to confirm or cancel with
     * reactions, such as `({ confirm }) => confirm("Reset settings?")`.
     * Delegates to `client.messages.confirm` with users defaulting to this message's author and this handler's
     * cancellation signal applied, combined with any supplied signal.
     * Pass users to let other people answer, such as `() => true` for anyone. The other options, defaults, permissions,
     * cleanup and failures are those of `client.messages.confirm`.
     * The result settles when listening ends, so the handler stays active until then. Returning it from a command callback reports an Err like a thrown error
     */
    readonly confirm: (
        input: MessageInput | MessageBuilder<true> | string,
        options?: ConfirmOptions,
    ) => ResultAsync<ConfirmResult<M>, ConfirmFailure | CancelledError>
    /**
     * Send this router's help in this message's channel, such as `({ sendHelp }) => sendHelp()`.
     * Takes the same optional settings as `help`, and `include` may also return a Promise. One page is sent as a plain
     * message, and several pages use `paginate` with its defaults, so only the command's author can flip them.
     * Invalid settings return ConfigurationError without sending anything. So does help with no visible entries, such as
     * a `command` that a user mistyped or that names a group or hidden command, with field `help`
     */
    readonly sendHelp: (
        options?: AsyncCommandContextHelpOptions,
    ) => ResultAsync<PaginateResult<M>, PaginateFailure | CancelledError>
}

/**
 * Matched-command context plus fully converted argument values, supplied to post-parse guards, execution and cooldown-key callbacks
 *
 * @category Commands
 */
export interface PrefixCommandExecutionContext<
    S extends CommandArgumentSchema = {},
    out M extends MessageCore = Message,
> extends PrefixCommandContext<M> {
    /** Frozen values keyed by schema names, such as `values.count`. Empty when no schema is supplied. Pre-parse guards and rejection callbacks never receive partial values */
    readonly values: CommandArgumentValues<S>
}

/**
 * Frozen message and matched prefix for `onUnmatched`, when parsing or lookup did not select an executable command
 *
 * @category Commands
 */
export interface PrefixCommandUnmatchedContext<out M extends MessageCore = Message> {
    /** Attached client available for explicit feedback. The router does not take ownership of its lifetime */
    readonly client: Client<M>
    /** Incoming frozen message with the attached client's selected fields only */
    readonly message: M
    /** Exact prefix selected before parsing declined, name lookup missed or a group needed a subcommand */
    readonly prefix: string
    /** Cancellation signal for cooperative feedback work. A promise that ignores it may keep running after the subscription closes */
    readonly signal: AbortSignal
    /**
     * Reply to the unmatched incoming message through the attached client, with this callback's cancellation signal already applied.
     * A string is sent as the reply's content, and a ready MessageBuilder is built automatically.
     * Delegates to `client.messages.reply`, including its validation, deadline, nonce, retry, cache and defect behavior.
     * Cancellation or a lost response can leave the reply posted. An Err does not always mean nothing was sent, and uncertain sends are not replayed.
     * Returning the result from the callback reports an Err like a thrown error
     */
    readonly reply: (
        input: ReplyInput | MessageBuilder<true> | string,
        options?: Omit<RequestOptions, "signal">,
    ) => ResultAsync<M, SendError | CancelledError | ConfigurationError>
}

/**
 * Decide whether a matched command may run, from raw context before argument conversion.
 * Return true to allow it, false to deny it silently, or `{ deny: "reason" }` to deny it with text that
 * `onReject: "reply"` sends. A promise of those values is awaited.
 * A false verdict is still counted, logged at Debug and passed to a custom onReject callback, but never sends an automatic reply.
 * Guards may also narrow `context.message` for `afterParse`, `cooldown.key` and `execute` through `Narrow`.
 * The built-in `guards` cover common checks. Throws, rejected promises, Err results and other values use subscription error reporting
 *
 * @category Commands
 */
export interface PrefixCommandGuard<M extends MessageCore = Message, Narrow = unknown> {
    (context: PrefixCommandContext<M>): PrefixCommandGuardResult | PromiseLike<PrefixCommandGuardResult>
    /** Type-only marker naming message properties guaranteed when this guard allows execution */
    readonly __message?: Narrow
}

/**
 * Decide whether a matched command may run after argument conversion, from the converted execution context.
 * Return true to allow it, false to deny it silently, or `{ deny: "reason" }` to deny it with text that
 * `onReject: "reply"` sends. A promise of those values is awaited.
 * Runs after `guard` and argument conversion, and before cooldown claims, so a denied command does not consume a cooldown.
 * A denial rejects with `CommandGuardRejected`, invoking `onReject` cleanly without running `execute`.
 * Throws, rejected promises, Err results and other values use subscription error reporting
 *
 * @category Commands
 */
export type PrefixCommandAfterParseGuard<
    S extends CommandArgumentSchema = {},
    M extends MessageCore = Message,
    G = unknown,
> = (
    context: NarrowedCommandContext<PrefixCommandExecutionContext<S, M>, M, G>,
) => PrefixCommandGuardResult | PromiseLike<PrefixCommandGuardResult>

/**
 * Run around every matched command of a router, in registration order, before its guards.
 * Call `next()` to continue and await it to observe completion. Not calling it stops the command, which is logged at Debug.
 * The rest of the chain runs at most once: Calling `next()` again, even concurrently, returns the first call's promise.
 * When the command fails, `next()` rejects with the command's own error, the same value its execute callback threw,
 * rejected with or returned in an Err
 *
 * A failure of the command is reported once with its command name, whatever the middleware does with the rejection.
 * Rethrowing that same error adds no second report. A different throw, rejection or returned Err from the middleware
 * is reported as a separate failure after the command's, also with the command name. Without a command failure, a
 * middleware failure is reported like a failed command and stops the command if `next()` was not called yet.
 * The command's failure is still reported when the subscription closes while the middleware is running
 *
 * @category Commands
 */
export type PrefixCommandMiddleware<M extends MessageCore = Message> = (
    context: PrefixCommandContext<M>,
    next: () => Promise<void>,
) => unknown

/**
 * Rejection feedback for a command: `"reply"` sends a short explanation, such as the missing argument and the command's
 * usage, the guard's deny reason or the cooldown's remaining time. `"silent"` sends nothing, and the rejection is still
 * logged at Debug. A guard returning false never sends an automatic reply, even with "reply" selected.
 * A function receives the context and rejection instead, including false guard denials
 *
 * So that repeated attempts do not make the bot repeat itself, `"reply"` answers an active cooldown key once until its
 * retry time, and a guard denial once per user and command every 5 seconds. Argument rejections are always answered.
 * A skipped reply is counted with the rejection and logged at Debug in the commands category.
 * A function is called for every rejection, so it can count attempts and apply its own limit, for example with `retryAtMs`
 *
 * @category Commands
 */
export type PrefixCommandRejectionFeedback<M extends MessageCore = Message> =
    "reply" | "silent" | ((context: PrefixCommandContext<M>, rejection: PrefixCommandRejection) => unknown)

/**
 * Configure how an attached router recognizes command messages, without connecting or subscribing during construction.
 * Prefix and parsing options, plus router-wide middleware, rejection feedback and optional feedback when a
 * command-like message has no executable match
 *
 * @category Commands
 */
export interface PrefixCommandsOptions<M extends MessageCore = Message> extends PrefixCommandParsing<M> {
    /** Prefix text, accepted-prefix list or per-message resolver, which may return a promise. If several prefixes match, the longest wins */
    readonly prefix: PrefixCommandPrefix<M>
    /**
     * Handle parser declines, unknown names and groups without a subcommand, optionally sending feedback.
     * An unknown name carries a `suggestion` when a registered name is close, and a parser decline carries a `reason` and the command `name` when the parser explained a syntax mistake, such as an unclosed quote from `commands.parseQuoted`.
     * Return normally or a promise that completes the work. The router does not interpret a successful return value or send a response.
     * The callback runs for every such message and anyone can cause that, so a reply sent from it needs the application's own limit, and in a channel shared with other bots the prefix may belong to a command of another bot.
     * Throws, rejected promises and returned Err results use the attachment's `onError` reporting, without retry.
     * Not called for ignored bots or messages without a matching prefix
     */
    readonly onUnmatched?: (context: PrefixCommandUnmatchedContext<M>, unmatched: PrefixCommandUnmatched) => unknown
    /**
     * Rejection feedback for commands that do not set their own `onReject`. Omit it to give no feedback, except in
     * runBot, which replies by default. Guards returning false never send an automatic reply
     */
    readonly onReject?: PrefixCommandRejectionFeedback<M>
    /** Middleware run around every matched command, in order. See PrefixCommandMiddleware */
    readonly use?: readonly PrefixCommandMiddleware<M>[]
    /**
     * Default cooldown store used when a command or group cooldown omits its own store.
     * Omit it to use the router's own in-memory store
     */
    readonly cooldownStore?: CooldownStore
}

/**
 * Storage that reserves a command cooldown and reports whether this invocation may execute.
 * A custom store must handle saving claims and sharing them across processes if needed.
 * Checking and reserving a full key must be atomic, so two concurrent calls cannot both claim the same key
 *
 * @category Commands
 */
export interface CooldownStore {
    /**
     * Reserve `input.key` for `input.durationMs` and return a claim immediately or through a promise.
     * Only `CooldownAcquired` permits the handler to run. Other claims give optional rejection feedback, without waiting or retrying.
     * Malformed claims, throws, rejected promises and returned Err results use subscription error reporting
     */
    claim(input: CommandCooldownRequest): CommandCooldownClaim | PromiseLike<CommandCooldownClaim>
    /**
     * Optionally give back a reservation when its command never ran, because a later cooldown of the same invocation was
     * active or failed. The router passes the original request and the acquired claim, at most once per claim.
     * Remove the key only while it still holds that reservation, for example by comparing `claim.retryAtMs`.
     * Without this method the reservation lasts until it expires, so a refused command also uses up its group's cooldown.
     * Throws, rejected promises and returned Err results use subscription error reporting
     */
    releaseClaim?(input: CommandCooldownRequest, claim: CommandCooldownClaim): void | PromiseLike<void>
}

/**
 * Limit how often a known command executes, per user by default.
 * Claimed after its guards, argument conversion and post-parse guards succeed, immediately before execution.
 * The router does not release an acquired claim after handler failure or cancellation
 *
 * @category Commands
 */
export interface PrefixCommandCooldown<
    S extends CommandArgumentSchema = {},
    M extends MessageCore = Message,
    G = unknown,
> {
    /** Whole milliseconds per reservation, from 1 through 2,147,483,647 */
    readonly durationMs: number
    /** Whose invocations share the cooldown: `user` (default), `channel` or `guild` */
    readonly per?: CommandCooldownPer
    /**
     * Store whose `claim` performs the reservation. Omit it to inherit an ancestor group's store, the router's
     * `cooldownStore` or the router's own memory store in this process, sized by the router's `cooldowns` option and
     * shared by every router derived from the same create
     */
    readonly store?: CooldownStore
    /**
     * Return a nonempty key suffix from the converted execution context, replacing the one selected by `per`.
     * The router adds the command's canonical name or full group path, so aliases share a reservation and different groups remain separate
     */
    readonly key?: (context: NarrowedCommandContext<PrefixCommandExecutionContext<S, M>, M, G>) => string
}

/**
 * Shared cooldown applied to every command registered inside a group before the command's own cooldown.
 * Claimed after group and command guards, argument conversion and post-parse guards succeed.
 * When a later cooldown refuses the command or fails, the claim is given back through the store's `releaseClaim`, which
 * the built-in stores have, so a refused command does not use up its group's cooldown
 *
 * @category Commands
 */
export interface PrefixCommandGroupCooldown<M extends MessageCore = Message, G = unknown> {
    /** Whole milliseconds per reservation, from 1 through 2,147,483,647 */
    readonly durationMs: number
    /** Whose invocations share the cooldown: `user` (default), `channel` or `guild` */
    readonly per?: CommandCooldownPer
    /**
     * Store whose `claim` performs the reservation. Omit it to inherit an outer group's store, the router's
     * `cooldownStore` or the router's own memory store
     */
    readonly store?: CooldownStore
    /**
     * Return a nonempty key suffix from the command context, replacing the one selected by `per`.
     * The router prefixes the group's canonical path so commands in the group share the reservation
     */
    readonly key?: (context: NarrowedCommandContext<PrefixCommandContext<M>, M, G>) => string
}

/**
 * Group identity, help metadata and optional shared guard and cooldown registered with `registerGroup`
 *
 * @category Commands
 */
export interface PrefixCommandGroup<M extends MessageCore = Message, G = unknown> extends PrefixCommandGroupDefinition {
    /** One guard or a list of guards run in order before any command in this group executes, outermost group first */
    readonly guard?: PrefixCommandGuard<M> | readonly PrefixCommandGuard<M>[]
    /** Shared cooldown evaluated outermost group first before the command's own cooldown */
    readonly cooldown?: PrefixCommandGroupCooldown<M, G>
}

/**
 * A command name and the application callback that handles it.
 * Dispatch runs router middleware and the command's guards, converts arguments, runs any `afterParse` guards, claims any cooldown and then calls `execute`.
 * Registration copies metadata and arguments but retains callback and cooldown-store references.
 * No automatic message or retry is provided, and successful return values are ignored
 *
 * @category Commands
 */
export interface PrefixCommand<
    S extends CommandArgumentSchema = {},
    M extends MessageCore = Message,
    G = unknown,
> extends PrefixCommandDefinition {
    /** Named positional conversions, read in property order. Omitted leaves `args` unrestricted and `values` empty */
    readonly arguments?: S
    /**
     * One guard or a list of guards, run in order before argument conversion. The first that denies stops the command.
     * Built-in community guards narrow `context.message.guildId` to `string` for `afterParse`, `cooldown.key` and `execute`.
     * Ancestor group guards run first from outermost group to innermost group, followed by these command guards.
     * Help visibility never grants authorization on its own
     */
    readonly guard?: PrefixCommandGuard<M> | readonly PrefixCommandGuard<M>[]
    /**
     * One post-parse guard or a list of post-parse guards, run in order after argument conversion and before cooldown claims.
     * Receives the converted `values` and any message narrowing from `guard`. The first that denies rejects with `CommandGuardRejected` without consuming a cooldown
     */
    readonly afterParse?: PrefixCommandAfterParseGuard<S, M, G> | readonly PrefixCommandAfterParseGuard<S, M, G>[]
    /**
     * Feedback after a denied guard, rejected arguments or a denied cooldown claim, overriding the router's `onReject`.
     * A function receives raw context and a safe rejection classification, not partially converted values.
     * Throws, rejected promises and returned Err results use attachment error reporting, without retry
     */
    readonly onReject?: PrefixCommandRejectionFeedback<M>
    /** Optional reservation required after the guards, arguments and post-parse guards succeed. A denied claim skips execution */
    readonly cooldown?: PrefixCommandCooldown<S, M, G>
    /**
     * Perform application work after the command is allowed and all arguments convert.
     * Return normally or a promise completing that work. A returned or resolved Err result is reported like a throw,
     * so `({ reply }) => reply("Pong")` reports a failed reply. Other successful values are ignored.
     * Throws, rejected promises and Err results use attachment `onError` reporting, with no automatic retry or cooldown rollback.
     * Pass `context.signal` to cancellable operations when application work should stop with the subscription
     */
    readonly execute: (context: NarrowedCommandContext<PrefixCommandExecutionContext<S, M>, M, G>) => unknown
}

/**
 * Commands keyed by name, as registerMany and the runBot commands option accept them. Each value defines one command without its name.
 * Omit `arguments` to leave raw args unrestricted, or set `arguments: {}` to reject positional arguments
 *
 * @category Commands
 */
export type PrefixCommandBatch<
    M extends MessageCore,
    S extends Readonly<Record<string, unknown>>,
    G extends Readonly<Record<string, unknown>> = {},
> = {
    readonly [K in keyof S]: Omit<
        PrefixCommand<S[K] extends CommandArgumentSchema ? S[K] : {}, M, G[K & keyof G]>,
        "name" | "arguments"
    > & {
        /** Argument schema for the command under this key. Omit it to leave positional arguments unrestricted.
         * Each descriptor is checked on its own, so a mistake such as an unknown type is reported on that descriptor
         */
        readonly arguments?: {
            readonly [A in keyof S[K]]: S[K][A] extends CommandArgumentDescriptor ? S[K][A] : CommandArgumentDescriptor
        }
    }
} & {
    readonly [K in keyof G]?: {
        /** Guard or guard list captured with its literal type so built-in community guards narrow `context.message` */
        readonly guard?: G[K]
    }
}

/**
 * Cooldown reservations kept in one memory store, up to that store's configured key limit.
 * Share this instance across commands that should use the same store.
 * Uses `Date.now()` to set expiry. It does not save claims, run a background timer or share claims with other processes
 *
 * @category Commands
 */
export interface MemoryCooldownStore {
    /** Maximum keys this store retains, fixed at creation */
    readonly maxEntries: number
    /** Current stored-key count. May include expired keys until a full store needs room or an explicit sweep removes them */
    readonly size: number
    /**
     * Atomically reserve the requested key, or report its active cooldown. Acquired expiry is `Date.now() + durationMs`.
     * A new key is never refused for lack of space: A full store removes expired keys first, then the reservation that
     * expires soonest, whose key can then claim again early.
     * Malformed keys or durations throw ConfigurationError. A throwing claim getter throws SdkDefect for `commands` with code `application.defect` and the thrown value as its cause
     */
    claim(input: CommandCooldownRequest): CommandCooldownClaim
    /**
     * Give back an acquired claim before it expires. Does nothing when the claim was not acquired or the key has expired
     * or holds a different reservation. Malformed input throws ConfigurationError, as in `claim`
     */
    releaseClaim(input: CommandCooldownRequest, claim: CommandCooldownClaim): void
    /** Remove keys expired according to `Date.now()` and return the number removed, without changing active reservations */
    sweep(): number
    /** Forget this store's reservations immediately, allowing new claims. Does not cancel handlers or clear other store instances */
    clear(): void
}

/**
 * Immutable registered commands and groups that can be attached to a client.
 * The `register` and `registerGroup` methods return new routers, so use the returned value for subsequent registrations and attachment.
 * Older routers and their active attachments keep the definitions they already had
 *
 * @category Commands
 */
export interface PrefixCommandRouter<in M extends MessageCore = Message> {
    /** Type-only variance marker requiring a compatible message shape when this router is assigned or attached */
    readonly __message?: (message: M) => void
    /** Frozen command descriptions in registration order across groups, without callbacks or resource candidates. Grouped entries include paths of registered names */
    readonly commands: readonly PrefixCommandMetadata[]
    /** Frozen plain group metadata in registration order, including empty groups, without group guard callbacks or cooldown stores */
    readonly groups: readonly PrefixCommandGroupMetadata[]
    /**
     * Return all registered commands and groups in registration order as structured frozen metadata, including hidden
     * entries, with `kind: "group"` distinguishing groups from executable commands
     */
    entries(): readonly PrefixCommandMetadata[]
    /**
     * Build frozen help-text pages locally, for example `router.help({ prefix: "!", maxLength: 2000 })`
     *
     * Root help lists immediate commands and groups in sibling registration order.
     * Selecting a group by its registered names shows that group and its immediate children, including empty groups, unless include rejects an ancestor.
     * Selecting one command with `command` shows focused help for that executable command, including its description, aliases, usage and detailed argument breakdown with bounds, choices and defaults.
     * Entries show full registered-name paths, aliases and descriptions, with `(Group)` marking groups.
     * Commands and groups registered with `hidden: true` never appear, nor does anything inside a hidden group.
     * Selecting a hidden group throws ConfigurationError as for a missing one, and selecting an unknown or hidden command, a group or an excluded command with `command` returns `[]`
     *
     * Arguments generate `<required>`, `[optional]` and `<rest...>` or `[rest...]` syntax unless explicit `usage` overrides it.
     * No schema means no inferred argument syntax, and an explicit empty usage suppresses it.
     * A selection that is empty, or whose group or ancestor include rejects, returns `[]`. Nothing is sent, and no prefix resolver, guard, cooldown or handler runs
     *
     * Pages respect the UTF-16 length limit and end between visible characters, so a character represented by two code units, a flag or a base character with combining marks is not split, but a page can be shorter than the limit and Markdown may still be split. Only a single character longer than the limit is cut, between code points.
     * Page-edge whitespace is trimmed and empty pages are removed, so joining pages is not a lossless reconstruction.
     * The caller selects pages to send and handles mentions
     *
     * Malformed options, ill-formed text, too-small limits and invalid visibility callbacks throw ConfigurationError.
     * A throwing option getter throws SdkDefect for `commands` with code `application.defect` and the thrown value as its cause, while another unexpected fault uses `sdk.defect`
     */
    help(options: CommandHelpOptions): readonly string[]
    /**
     * Build frozen help-text pages asynchronously, allowing `options.include` to return a Promise (for example to check
     * permissions or per-guild settings before showing commands).
     * Follows the same selection, formatting, hidden-entry filtering and pagination rules as `router.help`.
     * Rejects with ConfigurationError for malformed options or invalid/throwing predicates, and SdkDefect for throwing
     * option getters
     */
    filterHelp(options: AsyncCommandHelpOptions): Promise<readonly string[]>
    /**
     * Validate and add one executable command to a new router, at root unless `options.group` selects an existing parent by registered names.
     * Copies metadata and arguments while retaining callbacks and the cooldown store.
     * Names and aliases must not collide with sibling commands or groups under the router's case policy.
     * Invalid definitions, collisions and missing or alias-only parent paths throw ConfigurationError.
     * A throwing getter throws SdkDefect for `commands` with code `application.defect`, while another unexpected fault uses `sdk.defect`. The original router and its attachments are unchanged
     */
    register<
        const S extends CommandArgumentSchema = {},
        const G extends PrefixCommandGuard<M> | readonly PrefixCommandGuard<M>[] =
            PrefixCommandGuard<M> | readonly PrefixCommandGuard<M>[],
    >(
        command: Omit<PrefixCommand<S, M, G>, "guard"> & {
            /**
             * One guard or a list of guards, run in order before argument conversion. The first that denies stops the command.
             * Built-in community guards narrow `context.message.guildId` to `string` for `afterParse`, `cooldown.key` and `execute`
             */
            readonly guard?: G
        },
        options?: PrefixCommandRegistrationOptions,
    ): PrefixCommandRouter<M>
    /**
     * Validate and add a nonempty object of commands to one new router, in the order of its own enumerable string keys and under the same optional parent group.
     * Each object key supplies its command name. Omit `arguments` to leave raw args unrestricted, or set `arguments: {}` to reject positional arguments.
     * The router copies every definition before registration. Keys inherited by the batch object are ignored.
     * Recognized fields inside each definition are read once, including inherited and non-enumerable fields.
     * If any definition is invalid or any name collides, the whole call throws
     * ConfigurationError, without a partially registered router or changes to this router and its attachments.
     * The optional parent is validated and snapshotted once for the whole batch. A throwing getter throws SdkDefect for `commands` with code `application.defect`, while another unexpected fault uses `sdk.defect`.
     * Each entry retains its own inferred argument-value and narrowed message types
     */
    registerMany<
        const S extends Readonly<Record<string, unknown>>,
        const G extends Readonly<Record<string, unknown>> = {},
    >(
        commands: PrefixCommandBatch<M, S, G>,
        options?: PrefixCommandRegistrationOptions,
    ): PrefixCommandRouter<M>
    /**
     * Add a named group to a new router, at root or beneath an existing `options.group` path of registered names.
     * Register parents before children. Groups may declare optional `guard` and `cooldown` hooks that run outermost group
     * first before every command in the group while keeping `router.groups` callback-free metadata.
     * At dispatch, group names and aliases are consumed using whitespace separators before the command parser runs.
     * Invalid metadata, missing parents or sibling name collisions throw ConfigurationError.
     * A throwing getter throws SdkDefect for `commands` with code `application.defect`, while another unexpected fault uses `sdk.defect`. No callback runs and older routers remain unchanged
     */
    registerGroup<
        const G extends PrefixCommandGuard<M> | readonly PrefixCommandGuard<M>[] =
            PrefixCommandGuard<M> | readonly PrefixCommandGuard<M>[],
    >(
        group: Omit<PrefixCommandGroup<M, G>, "guard"> & {
            /** One guard or a list of guards run in order before any command in this group executes, outermost group first */
            readonly guard?: G
        },
        options?: PrefixCommandRegistrationOptions,
    ): PrefixCommandRouter<M>
    /**
     * Subscribe this router to `messageCreate` through the client's existing bounded event system.
     * Returns a Subscription immediately, without connecting the client or creating another queue.
     * Invalid options throw ConfigurationError, and a throwing onError getter throws SdkDefect for `commands` with code `application.defect`.
     * On a closing or closed client, attach returns an already-closed Subscription whose waitForClose succeeds, and writes a Warn log record with code events.registeredAfterShutdown.
     * Subscription options control scheduling, overflow and `onError` reports for callback failures.
     * With `partition`, the option `partitionReady` holds a key's messages until that key's own setup is done, as for client.on.
     * The held messages wait in the queue without using a concurrent command slot, and a hook that throws, rejects or returns an Err result reports each waiting message to the router's `onError`, without a command name, and runs no command for it.
     * A throwing `partition` function and an overflow that stops the router are reported to `onError` the same way, in the order the reports arrived. Without an `onError` they go to the client-level `onError` or the log.
     * The option without `partition` throws ConfigurationError.
     * Omitted or undefined settings default to eight concurrent commands and overflow dropOldest, so a burst never stops the router.
     * A failed command is reported with its command name, original error and message IDs to `onError`, or logged at Error without one.
     * A failed onUnmatched callback, prefix resolver or custom parser is reported the same way without a command name.
     * The router owns one bounded queue for its `onError` hook, which receives reports one at a time in order, as for client.on.
     * Rejected and unmatched commands are counted and logged at Debug in the commands category.
     * The observe option receives one handler observation per router invocation, including event and command middleware.
     * A matched command supplies its canonical command name, even when a guard denies it or middleware stops it.
     * Reported failures produce outcome failure, cancellation produces cancelled, and other completions produce success.
     * A message with no command match still produces an observation without a command name.
     * Only messages a person typed can run commands. Messages from bots are skipped unless `ignoreBots` is false, and so is every message whose type is neither Default nor Reply, such as the notice Fluxer posts with a new thread's name as its content. A message without a type, which Fluxer never sends, counts as typed.
     * Each attachment dispatches independently, so attaching twice can run the same command twice.
     * Call `subscription.close()` to detach it and signal cancellation, without shutting down the client.
     * The returned `subscription.waitForClose()` observes SDK cleanup, not completion of arbitrary application promises.
     * Cancellation prevents later dispatch stages but cannot forcibly stop application promises already running.
     * The client must have this router's message type `M`. A full-message router cannot attach to a client with omitted fields
     */
    attach(client: Client<M>, options?: EventHandlerOptions<M>): Subscription
    /**
     * Dispatch one message directly through this router's prefix matching, middleware, guards, argument conversion,
     * cooldowns and execution without creating a `messageCreate` subscription.
     * Returns true when a registered command matched and ran through dispatch, and false when the message was ignored,
     * had no matching prefix or did not match a registered command.
     * Command, guard, parser, prefix-resolver, cooldown-store and `onUnmatched` failures reject with their error so the
     * caller's own `messageCreate` pipeline or error boundary can handle them.
     * Pass `options.signal` to cancel later dispatch stages cooperatively, resolving to false when aborted
     */
    dispatch(client: Client<M>, message: M, options?: OperationOptions): Promise<boolean>
}

/**
 * Recognize message commands such as `!repeat hello` with the default API's optional `commands` tools.
 * Create a router, keep the new router returned by each registration and attach the final router to a client,
 * or pass the commands to runBot, which does all of that.
 * Construction is local. No connection or subscription starts until attachment
 *
 * @category Commands
 */
export interface Commands {
    /**
     * Create an empty router, for example `commands.create({ prefix: "!", parse: commands.parseQuoted })`.
     * Defaults to full Message typing. Supply the client's MessageCore or SelectedMessage type as `M` when it selects fewer fields.
     * Prefix resolvers, parsers, command callbacks and their context client keep that same message type.
     * Invalid options throw ConfigurationError, without including rejected prefix or parser values.
     * A throwing getter throws SdkDefect for `commands` with code `application.defect`, while another unexpected fault uses `sdk.defect`. No client connects and no feedback callback runs during creation
     */
    create<M extends MessageCore = Message>(options: PrefixCommandsOptions<M>): PrefixCommandRouter<M>
    /**
     * Split a suffix using single or double quotes and backslash escapes, retaining original argument text in `rawArgs`.
     * Use as `create({ prefix: "!", parse: commands.parseQuoted })` to opt in instead of the whitespace-only default.
     * Returns undefined for empty input or invalid names, and a `PrefixCommandParseRejection` with a fixed `reason` and the command `name` for an unclosed quote or a trailing escape, which `onUnmatched` receives. For `'a'b`, the single-quote `reason` adds that a quote followed directly by a letter or digit does not close the span. A double quote opens a span anywhere. A single quote opens one only at the start of a word and closes unless a letter or digit follows, so `don't` stays literal and `'Yes', 'No'` is `Yes,` and `No`. Empty quotes produce an empty token.
     * Runs synchronously without client or network work
     */
    parseQuoted<M extends MessageCore = Message>(
        input: PrefixCommandParseInput<M>,
        options?: ParseQuotedOptions,
    ): PrefixCommandParse | PrefixCommandParseRejection | undefined
    /**
     * Name the candidate closest to a misspelled name, such as `commands.suggest("pnig", ["ping", "help"])`, which returns `"ping"`.
     * This is the rule behind the `suggestion` of `CommandUnknownName`. It agrees with the router's suggestion for its default case-insensitive matching when the candidates are the registered names of one level.
     * The router also considers aliases and reports the command's own name for a near alias, whereas this helper returns the candidate that matched. A router created with `caseSensitive: true` compares case.
     * Case is ignored. A candidate counts when it is within one edit of a name of up to four characters, or within two edits of a longer name,
     * where an edit inserts, deletes or replaces one character, or swaps two adjacent characters. The closest candidate wins, and the earliest of equally close ones.
     * Returns the winning candidate as written, or undefined when none is close enough or the name is empty.
     * The helper applies no hidden-command filter, so pass only names that may be revealed.
     * Runs synchronously without client or network work.
     * A name that is not a string, candidates that are not an iterable of strings and a lone string as candidates throw ConfigurationError.
     * Candidates whose iterator lookup or iterator throws make it throw SdkDefect for `commands` with code `application.defect`, while another unexpected fault uses `sdk.defect`
     */
    suggest(name: string, candidates: Iterable<string>): string | undefined
    /**
     * Convert one token with a built-in argument descriptor, such as `commands.parseArgument("30m", { type: "duration" })`, which returns `1_800_000`.
     * The grammar is the router's own, so a token converts here exactly when it converts in a command with that descriptor.
     * Accepts every descriptor type except `custom`, whose parse function can be called directly.
     * The result has the descriptor's value type, such as a string for `id` and a MemberReference for `member`.
     * A rejected token returns undefined, as does a missing token unless the descriptor has a `default`, which is returned instead.
     * A `member` descriptor needs `options.guildId`, the community the token belongs to, and rejects every token without it.
     * Runs synchronously without a cache, client or network work.
     * A bad descriptor, a `custom` descriptor, a token that is neither a string nor undefined and bad options throw ConfigurationError.
     * A throwing getter or proxy trap in the descriptor or options throws SdkDefect for `commands` with code `application.defect`, while another unexpected fault uses `sdk.defect`
     */
    parseArgument<const D extends Exclude<CommandArgumentDescriptor, CommandArgumentCustom>>(
        token: string | undefined,
        descriptor: D,
        options?: CommandArgumentParseOptions,
    ): CommandArgumentValue<D> | undefined
    /**
     * Convert an array such as a command's `args` with one built-in descriptor, synchronously and without a client or network access.
     * Checks the token count first, then applies the rules of `parseArgument` to each token in order. A `member` needs `options.guildId`.
     * Each token gives one value. A `rest` flag never joins tokens and an omitted token never inserts a default or undefined.
     * Returns frozen values or the first rejection's zero-based index and reason, without echoing the input.
     * Invalid options, a malformed or custom descriptor, a non-array input or a missing or non-string entry encountered during conversion throw ConfigurationError.
     * A throwing getter or proxy trap throws SdkDefect for `commands` with code `application.defect`. Other unexpected faults use `sdk.defect`
     */
    parseList<const D extends Exclude<CommandArgumentDescriptor, CommandArgumentCustom>>(
        tokens: readonly string[],
        descriptor: D,
        options?: CommandArgumentListOptions,
    ): CommandArgumentListResult<NonNullable<CommandArgumentValue<D>>>
    /**
     * Create an empty in-memory cooldown store with a default limit of 10,000 keys, to share one store between routers.
     * An optional positive safe integer `maxEntries` changes that limit. A full store makes room rather than refusing a
     * new key, removing expired keys first and then the reservation that expires soonest.
     * Invalid options throw ConfigurationError. A throwing getter throws SdkDefect for `commands` with code `application.defect`, while another unexpected fault uses `sdk.defect`.
     * The store has no timer or persistence. Reuse it in command cooldown definitions and clear it explicitly to forget claims
     */
    memoryCooldowns(options?: MemoryCooldownOptions): MemoryCooldownStore
}

function createDefaultRouter<M extends MessageCore = Message>(
    options: PrefixCommandsOptions<M>,
): PrefixCommandRouter<M> {
    return localSetup(() => {
        const registry = new PrefixCommandRegistry<StoredDefaultCommand<M>, M, StoredDefaultGroupHooks<M>>(
            options,
            routerAdapterKeys,
        )
        return freezeRouter<M>(
            new DefaultPrefixCommandRouterOwner<M>(
                registry,
                readCaller(() => snapshotRouterSettings<M>(options)),
            ),
        )
    })
}

/** Default-API command tools exposed through the public `commands` namespace, with immediate creation and registration */
export const defaultCommands: Commands = Object.freeze({
    // Avoid structural variance probing across PrefixCommandsOptions -> Client -> EventEntryOf on the frozen wrapper
    create: createDefaultRouter as unknown as Commands["create"],
    parseQuoted: markQuotedParser(
        <M extends MessageCore = Message>(input: PrefixCommandParseInput<M>, options?: ParseQuotedOptions) =>
            localSetup(() => parseQuotedPrefixCommand(input, options)),
    ),
    suggest: (name: string, candidates: Iterable<string>) => localSetup(() => suggestName(name, candidates)),
    parseArgument: <const D extends Exclude<CommandArgumentDescriptor, CommandArgumentCustom>>(
        token: string | undefined,
        descriptor: D,
        options?: CommandArgumentParseOptions,
    ) => localSetup(() => parseCommandArgument(descriptor, token, options) as CommandArgumentValue<D> | undefined),
    parseList: ((tokens: readonly string[], descriptor: unknown, options?: CommandArgumentListOptions) =>
        localSetup(() => parseCommandArgumentList(tokens, descriptor, options))) as Commands["parseList"],
    memoryCooldowns: (options: MemoryCooldownOptions | undefined) =>
        localSetup(() => defaultMemoryCooldownStore(createMemoryCooldownStore(options))),
})

interface StoredDefaultCommand<in out M extends MessageCore> extends PrefixCommandDefinition {
    readonly guards: readonly PrefixCommandGuard<M>[]
    readonly afterParse: readonly PrefixCommandAfterParseGuard<CommandArgumentSchema, M>[]
    readonly onReject?: PrefixCommandRejectionFeedback<M>
    readonly cooldown?: {
        readonly store?: CooldownStore
        readonly durationMs: number
        readonly per: CommandCooldownPer
        readonly key?: (context: PrefixCommandExecutionContext<CommandArgumentSchema, M>) => string
    }
    readonly execute: (context: PrefixCommandExecutionContext<CommandArgumentSchema, M>) => unknown
}

interface StoredDefaultGroupHooks<in out M extends MessageCore> {
    readonly guards: readonly PrefixCommandGuard<M>[]
    readonly cooldown?: {
        readonly store?: CooldownStore
        readonly durationMs: number
        readonly per: CommandCooldownPer
        readonly key?: (context: PrefixCommandContext<M>) => string
    }
}

type RouterSettings<M extends MessageCore> = SharedRouterAdapterSettings<
    PrefixCommandsOptions<M>["onUnmatched"],
    PrefixCommandRejectionFeedback<M>,
    PrefixCommandMiddleware<M>,
    CooldownStore
>

class DefaultPrefixCommandRouterOwner<in out M extends MessageCore> {
    readonly #registry: PrefixCommandRegistry<StoredDefaultCommand<M>, M, StoredDefaultGroupHooks<M>>
    readonly #settings: RouterSettings<M>

    constructor(
        registry: PrefixCommandRegistry<StoredDefaultCommand<M>, M, StoredDefaultGroupHooks<M>>,
        settings: RouterSettings<M>,
    ) {
        this.#registry = registry
        this.#settings = settings
    }

    get commands(): readonly PrefixCommandMetadata[] {
        return this.#registry.commands
    }

    get groups(): readonly PrefixCommandGroupMetadata[] {
        return this.#registry.groups
    }

    entries(): readonly PrefixCommandMetadata[] {
        return this.#registry.entries
    }

    help(options: CommandHelpOptions): readonly string[] {
        return localSetup(() => commandHelp(this.#registry.visibleEntries, options, this.#registry.caseSensitive))
    }

    filterHelp(options: AsyncCommandHelpOptions): Promise<readonly string[]> {
        return commandHelpAsync(this.#registry.visibleEntries, options, this.#registry.caseSensitive).catch(
            (error: unknown) => {
                if (error instanceof ConfigurationError) throw error
                return localSetup(() => {
                    throw error
                })
            },
        )
    }

    register<
        const S extends CommandArgumentSchema = {},
        const G extends PrefixCommandGuard<M> | readonly PrefixCommandGuard<M>[] =
            PrefixCommandGuard<M> | readonly PrefixCommandGuard<M>[],
    >(
        command: Omit<PrefixCommand<S, M, G>, "guard"> & {
            /**
             * One guard or a list of guards, run in order before argument conversion. The first that denies stops the command.
             * Built-in community guards narrow `context.message.guildId` to `string` for `afterParse`, `cooldown.key` and `execute`
             */
            readonly guard?: G
        },
        options?: PrefixCommandRegistrationOptions,
    ): PrefixCommandRouter<M> {
        return localSetup(() =>
            freezeRouter<M>(
                new DefaultPrefixCommandRouterOwner<M>(
                    this.#registry.register(
                        readCaller(() => snapshotDefaultCommand<M>(command)),
                        options,
                    ),
                    this.#settings,
                ),
            ),
        )
    }

    registerMany<
        const S extends Readonly<Record<string, unknown>>,
        const G extends Readonly<Record<string, unknown>> = {},
    >(commands: PrefixCommandBatch<M, S, G>, options?: PrefixCommandRegistrationOptions): PrefixCommandRouter<M> {
        return localSetup(() => {
            const stored = readCaller(() => snapshotDefaultCommandBatch<M>(commands))
            return freezeRouter<M>(
                new DefaultPrefixCommandRouterOwner<M>(this.#registry.registerMany(stored, options), this.#settings),
            )
        })
    }

    registerGroup<
        const G extends PrefixCommandGuard<M> | readonly PrefixCommandGuard<M>[] =
            PrefixCommandGuard<M> | readonly PrefixCommandGuard<M>[],
    >(
        group: Omit<PrefixCommandGroup<M, G>, "guard"> & {
            readonly guard?: G
        },
        options?: PrefixCommandRegistrationOptions,
    ): PrefixCommandRouter<M> {
        return localSetup(() => {
            const { definition, hooks } = readCaller(() => snapshotDefaultGroup<M>(group))
            return freezeRouter<M>(
                new DefaultPrefixCommandRouterOwner<M>(
                    this.#registry.registerGroup(definition, options, hooks),
                    this.#settings,
                ),
            )
        })
    }

    attach(client: Client<M>, options?: EventHandlerOptions<M>): Subscription {
        const services = clientServices(client)
        const onError: unknown = localSetup(() => readCaller(() => options?.onError))
        if (onError !== undefined && typeof onError !== "function")
            throw new ConfigurationError("onError", 'The option "onError" must be a function')
        // The router's own hook gets one bounded queue, so a failed command only enqueues its report and the hook
        // never holds a command slot. client.on never sees onError: The subscription delivers its own reports (partitionReady
        // failures, a throwing partition function, overflow) to this same queue, so every report arrives in order, once
        const hooks =
            services && onError !== undefined
                ? services.failures.subscriptionQueue(
                      promiseHook(onError as (report: FailureReport) => unknown),
                      undefined,
                  )
                : undefined
        let subscriptionId: string | undefined
        const report =
            (services: ClientServices) => (message: M, name: string | undefined, cause: Cause.Cause<unknown>) =>
                Effect.withFiber((fiber) => {
                    // The dispatch runs as a promise, which carries the refusal itself to the subscription that ends quietly
                    if (services.failures.endedByShutdown(cause))
                        return Effect.failCause(cause) as unknown as Effect.Effect<void>
                    recordCommandFailure(name, cause, fiber.context)
                    try {
                        const internal = makeReport(
                            {
                                kind: "handler",
                                cause,
                                event: "messageCreate",
                                command: name,
                                subscriptionId,
                                message: messageReference(message),
                            },
                            services.logging.secrets,
                        )
                        if (!hooks) services.failures.report(internal, fiber.context)
                        else {
                            services.logging.count("handlerFailures")
                            hooks.offer(internal)
                        }
                    } catch (fault) {
                        services.logging.outputFailure(fault)
                    }
                    return Effect.void
                })
        const registered = client.on(
            "messageCreate",
            (message, signal) =>
                this.#dispatch(client, message, signal, services, services && report(services)).then(() => undefined),
            // Reports of the subscription itself, such as a failing partitionReady hook, join the router's queue
            routerSubscriptionOptions(options, hooks) as EventHandlerOptions<M>,
        )
        subscriptionId = registered.id
        return registered
    }

    dispatch(client: Client<M>, message: M, options?: OperationOptions): Promise<boolean> {
        return Promise.resolve().then(() => {
            const signalOption = localSetup(() => {
                validateDispatchTarget(client, message)
                return readCaller(() => {
                    if (options === undefined) return undefined
                    if (typeof options !== "object" || options === null || Array.isArray(options))
                        throw new ConfigurationError("commands", "Dispatch options must be an object")
                    for (const key of Reflect.ownKeys(options))
                        if (key !== "signal")
                            throw new ConfigurationError(
                                "commands",
                                typeof key === "string"
                                    ? `Unsupported dispatch option ${JSON.stringify(key)}`
                                    : "Dispatch options must not have symbol keys",
                            )
                    const rawSignal = options.signal
                    const invalidSignal = operationSignalError(rawSignal)
                    if (invalidSignal) throw invalidSignal
                    return rawSignal
                })
            })
            const controller = new AbortController()
            let detach: (() => void) | undefined
            if (signalOption !== undefined) {
                if (signalOption.aborted) controller.abort()
                else {
                    const forward = () => controller.abort()
                    signalOption.addEventListener("abort", forward, { once: true })
                    detach = () => signalOption.removeEventListener("abort", forward)
                }
            }
            return this.#dispatch(client, message, controller.signal, clientServices(client), undefined).finally(() =>
                detach?.(),
            )
        })
    }

    #dispatch(
        client: Client<M>,
        message: M,
        signal: AbortSignal,
        services: ClientServices | undefined,
        report:
            ((message: M, name: string | undefined, cause: Cause.Cause<unknown>) => Effect.Effect<void>) | undefined,
    ): Promise<boolean> {
        const registry = this.#registry
        const settings = this.#settings
        const logger: ClientLogger | undefined = services?.logging
        const operation = dispatchCommand<
            StoredDefaultCommand<M>,
            PrefixCommandContext<M>,
            PrefixCommandExecutionContext<CommandArgumentSchema, M>,
            ConfigurationError,
            never,
            M,
            StoredDefaultGroupHooks<M>
        >(registry, message, {
            logger,
            ...(report === undefined
                ? {}
                : { failed: (name: string | undefined, cause: Cause.Cause<unknown>) => report(message, name, cause) }),
            prefix: (resolver, value) => defaultCallback(() => resolver(value)),
            ...(services === undefined ? {} : { selfId: () => services.selfUserId() }),
            context: (match) =>
                Object.freeze({
                    client,
                    message,
                    prefix: match.prefix,
                    name: match.definition.name,
                    ...(match.path === undefined ? {} : { path: match.path }),
                    args: Object.freeze([...match.parse.args]),
                    rawArgs: match.parse.rawArgs,
                    signal,
                    reply: boundDefaultReply<M>(client, message, signal),
                    help: (options?: CommandContextHelpOptions) => this.help(contextHelpOptions(options, match.prefix)),
                    paginate: boundDefaultPaginate<M>(client, message, signal),
                    ask: boundDefaultAsk<M>(client, message, signal),
                    confirm: boundDefaultConfirm<M>(client, message, signal),
                    sendHelp: (options?: AsyncCommandContextHelpOptions) =>
                        new ResultAsync(
                            (async () => {
                                let pages: readonly string[]
                                try {
                                    pages = await this.filterHelp(asyncContextHelpOptions(options, match.prefix))
                                } catch (error) {
                                    if (error instanceof ConfigurationError) return err(error)
                                    throw error
                                }
                                if (signal.aborted) return err(new CancelledError("commands"))
                                const sendable = sendableHelp(pages)
                                if (sendable instanceof ConfigurationError) return err(sendable)
                                return await boundDefaultPaginate<M>(client, message, signal)(sendable)
                            })(),
                        ),
                }) as PrefixCommandContext<M>,
            ...(settings.use.length === 0
                ? {}
                : {
                      around: (context: PrefixCommandContext<M>, rest: Effect.Effect<void, ConfigurationError>) =>
                          aroundCommand<M, ConfigurationError>(
                              settings.use,
                              context,
                              rest,
                              report && ((cause) => report(message, context.name, cause)),
                          ),
                  }),
            groupGuard: (group, context) =>
                group.hook.guards.length === 0
                    ? Effect.succeed(true)
                    : Effect.gen(function* () {
                          for (const guard of group.hook.guards) {
                              if (signal.aborted) return yield* Effect.interrupt
                              const verdict: unknown = yield* defaultCallback(() => guard(context))
                              if (verdict !== true) return verdict
                          }
                          return true
                      }),
            guard: (definition, context) =>
                definition.guards.length === 0
                    ? Effect.succeed(true)
                    : Effect.gen(function* () {
                          for (const guard of definition.guards) {
                              if (signal.aborted) return yield* Effect.interrupt
                              const verdict: unknown = yield* defaultCallback(() => guard(context))
                              if (verdict !== true) return verdict
                          }
                          return true
                      }),
            convert: (definition, context) =>
                convertCommandArguments(definition.arguments, context.args, { guildId: context.message.guildId }),
            executionContext: (context, values) =>
                Object.freeze({
                    ...context,
                    values: values as CommandArgumentValues<CommandArgumentSchema>,
                }),
            afterParse: (definition, context) =>
                definition.afterParse.length === 0
                    ? Effect.succeed(true)
                    : Effect.gen(function* () {
                          for (const guard of definition.afterParse) {
                              if (signal.aborted) return yield* Effect.interrupt
                              const verdict: unknown = yield* defaultCallback(() => guard(context))
                              if (verdict !== true) return verdict
                          }
                          return true
                      }),
            unmatched:
                settings.onUnmatched === undefined
                    ? undefined
                    : (match) =>
                          defaultCallback(() =>
                              settings.onUnmatched!(
                                  Object.freeze({
                                      client,
                                      message,
                                      prefix: match.prefix,
                                      signal,
                                      reply: boundDefaultReply<M>(client, message, signal),
                                  }),
                                  match.unmatched,
                              ),
                          ),
            feedback: (definition) => resolveFeedbackMode(definition.onReject, settings.onReject),
            reject: (definition, context, rejection, now) => {
                const feedback = definition.onReject ?? settings.onReject
                if (feedback === undefined || feedback === "silent") return Effect.void
                if (feedback === "reply") {
                    const path = context.path ?? [context.name]
                    const metadata = registry.commands.find((command) =>
                        sameCommandPath(command.path ?? [command.name], path),
                    )
                    const text = rejectionReply(rejection, metadata, context.prefix, now)
                    return text === undefined ? Effect.void : defaultCallback(() => context.reply(text))
                }
                return defaultCallback(() => feedback(context, rejection))
            },
            groupCooldown: (group, context, routerStore, groups, groupIndex) =>
                defaultCooldownClaim<M>(
                    group.hook.cooldown,
                    group.path,
                    context,
                    routerStore,
                    resolveCooldownStore(group.hook.cooldown?.store, groups, groupIndex, settings.cooldownStore),
                ),
            cooldown: (definition, context, routerStore, groups) =>
                defaultCooldownClaim<M>(
                    definition.cooldown,
                    context.path ?? definition.name,
                    context,
                    routerStore,
                    resolveCooldownStore(definition.cooldown?.store, groups, groups.length, settings.cooldownStore),
                ),
            execute: (definition, context) => defaultCallback(() => definition.execute(context)),
            active: () => !signal.aborted,
        })
        if (signal.aborted) return Promise.resolve(false)
        const controller = new AbortController()
        const abort = () => controller.abort()
        signal.addEventListener("abort", abort, { once: true })
        // The router runs as a client.on handler, so its commands share that invocation's rejection records. A test
        // client's manual clock, when attached, also times its cooldowns and rejection replies
        const clock = services?.logging.clock
        const timed = clock === undefined ? operation : operation.pipe(Effect.provideService(Clock.Clock, clock))
        return Effect.runPromiseExit(withRejectionScope(timed, currentRejectionScope()), { signal: controller.signal })
            .then((exit) => {
                if (Exit.isSuccess(exit)) return exit.value
                if (!Cause.hasInterruptsOnly(exit.cause)) throw primaryError(exit.cause)
                if (signal.aborted) return false
                throw primaryError(exit.cause)
            })
            .finally(() => signal.removeEventListener("abort", abort))
    }
}

/**
 * Run middleware in order around the rest of a command. Each stage, including the rest, runs at most once: A repeated
 * or concurrent `next()` returns the first call's promise, which rejects with the command's primary error.
 * The command's failure is reported once with its command name whether middleware recovers from it, rethrows it or
 * replaces it. A different middleware failure is reported after it, and interruption keeps an earlier command failure
 */
function aroundCommand<M extends MessageCore, E>(
    middleware: readonly PrefixCommandMiddleware<M>[],
    context: PrefixCommandContext<M>,
    rest: Effect.Effect<void, E>,
    report: ((cause: Cause.Cause<unknown>) => Effect.Effect<void>) | undefined,
): Effect.Effect<void, E> {
    const signal = context.signal
    return Effect.withFiber((fiber) => {
        const rejections = fiberRejectionScope(fiber.context)
        let outcome: Promise<Exit.Exit<void, E>> | undefined
        let restExit: Exit.Exit<void, E> | undefined
        let restError: unknown
        const stages: Promise<void>[] = []
        const step = (index: number): Promise<void> => {
            const started = stages[index]
            if (started !== undefined) return started
            if (index < middleware.length) {
                const stage = new Promise<unknown>((resolve) =>
                    resolve(inRejectionScope(rejections, () => middleware[index]!(context, () => step(index + 1)))),
                ).then(throwIfErr)
                stages[index] = stage
                return stage
            }
            // The rest keeps the dispatch Clock, which times its cooldown claim
            const timed = rest.pipe(Effect.provideService(Clock.Clock, fiber.getRef(Clock.Clock)))
            const stage = (outcome = Effect.runPromiseExit(withRejectionScope(timed, rejections), { signal })).then(
                (exit) => {
                    restExit = exit
                    if (Exit.isFailure(exit)) throw (restError = primaryError(exit.cause))
                },
            )
            // allow-silent: settleAround reports the saved command failure even when no middleware awaits this rejection
            stage.catch(() => undefined)
            stages[index] = stage
            return stage
        }
        const settle = settleAroundCommand(
            () => restExit,
            (cause) => primaryError(cause) === restError,
            report,
        )
        // @effect-diagnostics-next-line unknownInEffectCatch:off
        return Effect.tryPromise({ try: () => step(0), catch: (error) => error }).pipe(
            Effect.exit,
            // Middleware that did not await next still waits for the command, so its failure is not lost
            Effect.tap(() => Effect.promise(() => outcome ?? Promise.resolve(undefined))),
            Effect.flatMap((exit) =>
                settle.finish(
                    Exit.isSuccess(exit)
                        ? undefined
                        : Cause.hasInterrupts(exit.cause)
                          ? exit.cause
                          : Cause.die(primaryError(exit.cause)),
                ),
            ),
            Effect.onExit(() => settle.saved),
        ) as Effect.Effect<void, E>
    })
}

function snapshotRouterSettings<M extends MessageCore>(options: PrefixCommandsOptions<M>): RouterSettings<M> {
    return snapshotRouterAdapterSettings<
        PrefixCommandsOptions<M>["onUnmatched"],
        PrefixCommandRejectionFeedback<M>,
        PrefixCommandMiddleware<M>,
        CooldownStore
    >(options)
}

function snapshotDefaultGroup<M extends MessageCore>(
    group: unknown,
): { readonly definition: PrefixCommandGroupDefinition; readonly hooks?: StoredDefaultGroupHooks<M> } {
    return snapshotStoredGroup<PrefixCommandGuard<M>, NonNullable<StoredDefaultGroupHooks<M>["cooldown"]>>(group)
}

function snapshotDefaultCommand<M extends MessageCore>(command: unknown, keyedName?: string): StoredDefaultCommand<M> {
    return snapshotStoredCommand<
        StoredDefaultCommand<M>["execute"],
        PrefixCommandGuard<M>,
        PrefixCommandAfterParseGuard<CommandArgumentSchema, M>,
        PrefixCommandRejectionFeedback<M>,
        NonNullable<StoredDefaultCommand<M>["cooldown"]>
    >(command, keyedName)
}

function snapshotDefaultCommandBatch<M extends MessageCore>(commands: unknown): readonly StoredDefaultCommand<M>[] {
    return snapshotStoredCommandBatch(commands, (value, name) => snapshotDefaultCommand<M>(value, name))
}

/**
 * Create the command tools a runBot commands option describes, registering its keyed commands or its register callback.
 * Rejections are answered with `onReject: "reply"` unless the option selects other feedback.
 * Bot-authored messages are skipped as the runBot ignoreBots setting says, unless the option sets its own ignoreBots.
 * Misuse throws ConfigurationError. A register callback's own throw becomes ApplicationError naming `runBot commands`
 */
export function botRouter<M extends MessageCore>(
    options: PrefixCommandsOptions<M> & {
        readonly commands: unknown
    },
    ignoreBots: boolean,
): PrefixCommandRouter<M> {
    if (typeof options !== "object" || options === null || Array.isArray(options))
        throw new ConfigurationError("commands", "The commands option must be an object")
    checkBotCommandKeys(options, routerAdapterKeys)
    // The onError hook and delivery settings belong to the router's attachment, which runBot makes with them
    const {
        commands: definitions,
        onError: _onError,
        concurrency: _concurrency,
        partition: _partition,
        partitionReady: _partitionReady,
        overflow: _overflow,
        maxPendingMessages: _maxPendingMessages,
        maxPendingBytes: _maxPendingBytes,
        hungHandlerMs: _hungHandlerMs,
        ...settings
    } = options as typeof options & EventHandlerOptions
    const router = defaultCommands.create<M>({
        ...settings,
        ignoreBots: settings.ignoreBots ?? ignoreBots,
        onReject: settings.onReject ?? "reply",
    })
    if (typeof definitions === "function") {
        const registered: unknown = registerCallback(() => definitions(router))
        if (
            typeof registered !== "object" ||
            registered === null ||
            !(registered instanceof DefaultPrefixCommandRouterOwner)
        )
            throw new ConfigurationError("commands", "A commands register callback must return the registered router", {
                hint: "Return the new router that router.register returns, because routers are immutable",
            })
        return registered as PrefixCommandRouter<M>
    }
    return router.registerMany<Readonly<Record<string, undefined>>, {}>(
        definitions as PrefixCommandBatch<M, Readonly<Record<string, undefined>>, {}>,
    )
}

/** Reply to one message with a string or message input, applying the handler's cancellation signal */
export function boundDefaultReply<M extends MessageCore>(
    client: Client<M>,
    message: M,
    signal: AbortSignal,
): PrefixCommandContext<M>["reply"] {
    return (input, options) => client.messages.reply(message, input, bindDefaultReplyOptions(options, signal))
}

function boundDefaultPaginate<M extends MessageCore>(
    client: Client<M>,
    message: M,
    signal: AbortSignal,
): PrefixCommandContext<M>["paginate"] {
    return (pages, options) =>
        client.messages.paginate(message.channelId, pages, askerPageOptions(options, message.author.id, signal))
}

function boundDefaultAsk<M extends MessageCore>(
    client: Client<M>,
    message: M,
    signal: AbortSignal,
): PrefixCommandContext<M>["ask"] {
    return <A>(input: MessageInput | MessageBuilder<true> | string, options?: AskOptions<A>) =>
        client.messages.ask<A>(
            message.channelId,
            input,
            askerTextOptions<AskOptions<A>>(options, message.author.id, signal),
        )
}

function boundDefaultConfirm<M extends MessageCore>(
    client: Client<M>,
    message: M,
    signal: AbortSignal,
): PrefixCommandContext<M>["confirm"] {
    return (input, options) =>
        client.messages.confirm(message.channelId, input, askerPageOptions(options, message.author.id, signal))
}

function bindDefaultReplyOptions(
    options: Omit<RequestOptions, "signal"> | undefined,
    signal: AbortSignal,
): RequestOptions {
    if (options === undefined) return { signal }
    if (typeof options !== "object" || options === null || Array.isArray(options)) return options as RequestOptions
    // Bind cancellation without reading getters before the operation's async validation and defect boundary
    return new Proxy(Object.create(null) as RequestOptions, {
        get: (_target, property) => (property === "signal" ? signal : Reflect.get(options, property, options)),
        ownKeys: () => Reflect.ownKeys(options),
        getOwnPropertyDescriptor: (_target, property) => {
            const descriptor = Reflect.getOwnPropertyDescriptor(options, property)
            return descriptor === undefined ? undefined : { ...descriptor, configurable: true }
        },
    })
}

function defaultCooldownClaim<M extends MessageCore>(
    cooldown:
        | {
              readonly store?: CooldownStore
              readonly durationMs: number
              readonly per: CommandCooldownPer
              readonly key?: (context: PrefixCommandExecutionContext<CommandArgumentSchema, M>) => string
          }
        | undefined,
    namespace: string | readonly string[],
    context: PrefixCommandExecutionContext<CommandArgumentSchema, M>,
    routerStore: LocalMemoryCooldownStore,
    store: CooldownStore | undefined,
): Effect.Effect<CooldownAttempt | undefined, ConfigurationError> {
    if (cooldown === undefined) return Effect.succeed(undefined)
    return defaultCallback(() => cooldown.key?.(context) ?? cooldownSuffix(cooldown.per, context.message)).pipe(
        Effect.flatMap((key) => configurationEffect(() => cooldownRequest(namespace, key, cooldown.durationMs))),
        Effect.flatMap((request) => {
            const claim: Effect.Effect<unknown, ConfigurationError> =
                store !== undefined
                    ? defaultCallback(() => store.claim(request))
                    : // The router's own store reads the dispatch Clock, the wall time its rejection replies also use,
                      // so a test client's manual clock moves both
                      Clock.clockWith((clock) =>
                          configurationEffect(() => {
                              const claimed = routerStore.claim(request, clock.currentTimeMillisUnsafe())
                              if (claimed._tag === "Failure") throw claimed.error
                              return claimed.value
                          }),
                      )
            return Effect.map(claim, (value) => ({
                key: request.key,
                claim: value,
                release: (acquired) =>
                    store === undefined
                        ? Effect.sync(() => void routerStore.release(request, acquired))
                        : defaultCallback(() => store.releaseClaim?.(request, acquired)),
            }))
        }),
    )
}

function defaultMemoryCooldownStore(owner: LocalMemoryCooldownStore): MemoryCooldownStore {
    return Object.freeze({
        maxEntries: owner.maxEntries,
        get size() {
            return owner.size
        },
        claim: (input: CommandCooldownRequest) => {
            const result = localSetup(() => owner.claim(readCaller(() => snapshotClaimInput(input))))
            if (result._tag === "Success") return result.value
            throw result.error
        },
        releaseClaim: (input: CommandCooldownRequest, claim: CommandCooldownClaim) => {
            const result = localSetup(() =>
                owner.release(
                    readCaller(() => snapshotClaimInput(input)),
                    claim,
                ),
            )
            if (result._tag === "Failure") throw result.error
        },
        sweep: () => owner.sweep(),
        clear: () => owner.clear(),
    })
}

function freezeRouter<M extends MessageCore>(router: DefaultPrefixCommandRouterOwner<M>): PrefixCommandRouter<M> {
    // Avoid structural variance probing across PrefixCommandAfterParseGuard -> Client -> EventEntryOf
    return Object.freeze(router) as unknown as PrefixCommandRouter<M>
}

/** Run an application callback, treating a returned or resolved Err result like a throw of its error */
function defaultCallback<A>(callback: () => A | PromiseLike<A>): Effect.Effect<A> {
    return Effect.withFiber((fiber) => {
        // Operations the callback starts hold their rejection records for the command's outcome
        const rejections = fiberRejectionScope(fiber.context)
        return Effect.tryPromise({
            try: () =>
                Promise.resolve()
                    .then(() => inRejectionScope(rejections, callback))
                    .then((value) => {
                        throwIfErr(value)
                        return value
                    }),
            catch: (error): never => {
                throw error
            },
        })
    })
}
