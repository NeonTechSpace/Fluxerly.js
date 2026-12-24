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
    PrefixCommandMetadata,
    PrefixCommandGuardResult,
    PrefixCommandParse,
    PrefixCommandParseInput,
    PrefixCommandParseRejection,
    PrefixCommandParsing,
    PrefixCommandPrefixValue,
    PrefixCommandRejection,
    PrefixCommandRegistrationOptions,
    PrefixCommandUnmatched,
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
import type { CommandContextHelpOptions, CommandHelpOptions } from "#sdk/command-help"
import {
    asyncContextHelpOptions,
    commandHelp,
    commandHelpEffect,
    contextHelpOptions,
    sendableHelp,
} from "#sdk/internal/command-help"
import { parseQuotedPrefixCommand } from "#sdk/commands"
import { ConfigurationError } from "#sdk/errors"
import { readCaller, readInput, suspendMarked } from "#sdk/internal/defects"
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
import {
    convertCommandArguments,
    parseCommandArgument,
    parseCommandArgumentList,
} from "#sdk/internal/command-arguments"
import { suggestName } from "#sdk/internal/suggest"
import type { SendError } from "#sdk/message-errors"
import type { MessageBuilder } from "#sdk/builders"
import type { Message, MessageCore, MessageInput, ReplyInput } from "#sdk/messages"
import type { AskFailure, AskOptions, AskResult } from "#sdk/message-prompt"
import { askerPageOptions, askerTextOptions } from "#sdk/internal/reaction-pages"
import type { ConfirmFailure, ConfirmOptions, ConfirmResult } from "#sdk/reaction-confirm"
import type { PageInput, PaginateFailure, PaginateOptions, PaginateResult } from "#sdk/reaction-pages"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import type * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as Scope from "effect/Scope"
import { clientServices } from "#sdk/internal/client-registry"
import { omitOwnedWorker } from "#sdk/internal/client/ownership"
import { makeReport, messageReference, primaryError, type InternalReport } from "#sdk/internal/failures"
import type { ClientLogger } from "#sdk/internal/logging"
import { omitRejectionScope } from "#sdk/internal/rejection-scope"
import { recordCommandFailure } from "#sdk/internal/events"
import type { Client, EventHandlerOptions, Subscription } from "./effect.js"
import type { RequestOptions } from "./client.js"

/**
 * Choose the text prefix, page length and visible entries for native `router.filterHelp`, accepting a boolean or an
 * Effect `include` predicate.
 * Help reads registered metadata only, without connecting a client, executing commands or sending messages
 *
 * @category Commands
 */
export interface EffectCommandHelpOptions<E = never, R = never> extends Omit<CommandHelpOptions, "include"> {
    /**
     * Return true to show an entry or false to exclude it, directly or through an Effect.
     * Entries registered with `hidden: true`, and everything inside a hidden group, are left out before this callback runs
     */
    readonly include?: (command: PrefixCommandMetadata) => boolean | Effect.Effect<boolean, E, R>
}

/**
 * Choose help pages for native `context.sendHelp`, accepting a boolean or an Effect `include` predicate
 *
 * @category Commands
 */
export interface EffectCommandContextHelpOptions<E = never, R = never> extends Omit<
    CommandContextHelpOptions,
    "include"
> {
    /** Return false to leave an entry out, directly or through an Effect. Hidden entries never appear */
    readonly include?: (command: PrefixCommandMetadata) => boolean | Effect.Effect<boolean, E, R>
}

/**
 * Message and parsed arguments for a native command's guard and rejection callback. These values cannot be changed.
 * Post-parse guards, execution and cooldown-key callbacks receive the extended context with converted values.
 * Native callbacks run in the attachment's Effect context, with interruption rather than the default API's AbortSignal field
 *
 * @category Commands
 */
export interface PrefixCommandContext<out M extends MessageCore = Message> {
    /** Client supplied to `attach`, available for explicit Effect operations. The application still owns its connection and shutdown */
    readonly client: Client<M>
    /** Frozen incoming message with the attached client's selected fields. The router does not fetch omitted fields */
    readonly message: M
    /** Exact prefix selected for this invocation, such as `!` or `!!` */
    readonly prefix: string
    /** Registered command name, regardless of the alias or letter case used in the message */
    readonly name: string
    /** Frozen registered names through this command, such as `["admin", "inspect"]`. Absent at root and does not imply authorization */
    readonly path?: readonly string[]
    /** Parsed string tokens copied to a frozen array, preserved alongside any converted values */
    readonly args: readonly string[]
    /** Argument text retained by the parser. The default removes command-name separator whitespace but preserves the remainder */
    readonly rawArgs: string
    /**
     * Reply to the incoming message through the attached client. The returned Effect follows handler interruption and can fail with SendError.
     * A string is sent as the reply's content, such as `reply("Pong")`, and a ready MessageBuilder is built automatically.
     * Delegates to `client.messages.reply`, including its validation, deadline, nonce, retry, cache and defect behavior.
     * Interruption or a lost response can leave the reply posted. Failure does not always mean nothing was sent, and uncertain sends are not replayed.
     * The router replies on its own only when `onReject: "reply"` is selected
     */
    readonly reply: (
        input: ReplyInput | MessageBuilder<true> | string,
        options?: RequestOptions,
    ) => Effect.Effect<M, SendError>
    /**
     * Build help pages from the router that matched this command, for example `({ help, reply }) => reply(help()[0] ?? "No commands")`.
     * Takes the same settings as `router.help`, all optional: The prefix defaults to the one this message used and the
     * page length to 2,000 UTF-16 code units. Nothing is sent. Invalid settings throw ConfigurationError as `router.help` does
     */
    readonly help: (options?: CommandContextHelpOptions) => readonly string[]
    /**
     * Show several pages in this message's channel that the command's author flips with ◀ and ▶ reactions, such as `({ paginate }) => paginate(["First", "Second"])`.
     * Delegates to `client.messages.paginate` with users defaulting to this message's author.
     * Pass users to let other people flip, such as `() => true` for anyone. The other options, defaults, permissions, cleanup and failures are those of `client.messages.paginate`.
     * The Effect completes when listening ends, so the handler stays active until then
     */
    readonly paginate: (
        pages: readonly PageInput[],
        options?: PaginateOptions,
    ) => Effect.Effect<PaginateResult<M>, PaginateFailure>
    /**
     * Ask the command's author a question in this channel, for example `ask("Reply with a name")`.
     * Only a direct reply to this prompt counts. The handler stays active until the first answer or timeout
     * (60,000 ms by default). A parser returning undefined ends with reason invalid.
     * Delegates to `client.messages.ask` for sending, matching, cleanup and failures.
     * Interrupting the Effect stops listening and interrupts any pending send
     */
    readonly ask: <A = string>(
        input: MessageInput | MessageBuilder<true> | string,
        ...args: string extends A ? [options?: AskOptions<A>] : [options: AskOptions<A>]
    ) => Effect.Effect<AskResult<M, A>, AskFailure>
    /**
     * Send a confirmation prompt in this message's channel and wait for the command's author to confirm or cancel with
     * reactions, such as `({ confirm }) => confirm("Reset settings?")`.
     * Delegates to `client.messages.confirm` with users defaulting to this message's author.
     * Pass users to let other people answer, such as `() => true` for anyone. The other options, defaults, permissions,
     * cleanup and failures are those of `client.messages.confirm`.
     * The Effect completes when listening ends, so the handler stays active until then
     */
    readonly confirm: (
        input: MessageInput | MessageBuilder<true> | string,
        options?: ConfirmOptions,
    ) => Effect.Effect<ConfirmResult<M>, ConfirmFailure>
    /**
     * Send this router's help in this message's channel, such as `({ sendHelp }) => sendHelp()`.
     * Takes the same optional settings as `help`, and `include` may also return an Effect. One page is sent as a plain
     * message, and several pages use `paginate` with its defaults, so only the command's author can flip them.
     * Invalid settings fail with ConfigurationError without sending anything. So does help with no visible entries, such as
     * a `command` that a user mistyped or that names a group or hidden command, with field `help`
     */
    readonly sendHelp: <E = never, R = never>(
        options?: EffectCommandContextHelpOptions<E, R>,
    ) => Effect.Effect<PaginateResult<M>, PaginateFailure | E, R>
}

/**
 * Command context supplied to post-parse guards, execution and cooldown-key callbacks only after the complete argument schema succeeds
 *
 * @category Commands
 */
export interface PrefixCommandExecutionContext<
    S extends CommandArgumentSchema = {},
    out M extends MessageCore = Message,
> extends PrefixCommandContext<M> {
    /** Frozen values keyed by schema names, such as `values.count`, or an empty object when no schema is supplied. Not available to pre-parse guards or rejection callbacks */
    readonly values: CommandArgumentValues<S>
}

/**
 * Frozen message and prefix for native `onUnmatched` feedback, without an assumed command or converted arguments
 *
 * @category Commands
 */
export interface PrefixCommandUnmatchedContext<out M extends MessageCore = Message> {
    /** Attached client for explicit feedback operations, without transferring its lifetime to the router */
    readonly client: Client<M>
    /** Incoming frozen message with the client's selected fields only */
    readonly message: M
    /** Exact prefix selected before parsing declined, name lookup missed or a group needed a subcommand */
    readonly prefix: string
    /**
     * Reply to the unmatched incoming message through the attached client, inheriting this callback's interruption.
     * A string is sent as the reply's content, and a ready MessageBuilder is built automatically.
     * Delegates to `client.messages.reply`, including its validation, deadline, nonce, retry, cache and defect behavior.
     * Interruption or a lost response can leave the reply posted. Failure does not always mean nothing was sent, and uncertain sends are not replayed
     */
    readonly reply: (
        input: ReplyInput | MessageBuilder<true> | string,
        options?: RequestOptions,
    ) => Effect.Effect<M, SendError>
}

/**
 * Decide whether a matched command may run, from raw context before argument conversion.
 * The Effect produces true to allow it, false to deny it silently, or `{ deny: "reason" }` to deny it with text that
 * `onReject: "reply"` sends. The built-in `guards` cover common checks.
 * Guards may also narrow `context.message` for `afterParse`, `cooldown.key` and `execute` through `Narrow`.
 * A false verdict is still counted, logged at Debug and passed to a custom onReject callback, but never sends an automatic reply.
 * Failures, defects and other values use subscription error reporting
 *
 * @category Commands
 */
export interface PrefixCommandGuard<E = never, R = never, M extends MessageCore = Message, Narrow = unknown> {
    (context: PrefixCommandContext<M>): Effect.Effect<PrefixCommandGuardResult, E, R>
    /** Type-only marker naming message properties guaranteed when this guard allows execution */
    readonly __message?: Narrow
}

/**
 * Decide whether a matched command may run after argument conversion, from the converted execution context.
 * The Effect produces true to allow it, false to deny it silently, or `{ deny: "reason" }` to deny it with text that
 * `onReject: "reply"` sends.
 * Runs after `guard` and argument conversion, and before cooldown claims, so a denied command does not consume a cooldown.
 * A denial rejects with `CommandGuardRejected`, invoking `onReject` cleanly without running `execute`.
 * Non-Effect returns and invalid verdicts fail with ConfigurationError.
 * Failures and defects use subscription error reporting rather than rejection feedback
 *
 * @category Commands
 */
export type PrefixCommandAfterParseGuard<
    E = never,
    R = never,
    S extends CommandArgumentSchema = {},
    M extends MessageCore = Message,
    G = unknown,
> = (
    context: NarrowedCommandContext<PrefixCommandExecutionContext<S, M>, M, G>,
) => Effect.Effect<PrefixCommandGuardResult, E, R>

/**
 * Run around every matched command of a router, in registration order, before its guards.
 * Include `next` in the returned Effect to continue. Leaving it out stops the command, which is logged at Debug.
 * The rest of the chain runs at most once: Evaluating `next` again, even concurrently as in
 * `Effect.all([next, next], { concurrency: 2 })`, waits for the first run and repeats its outcome.
 * When the command fails, `next` fails with the command's own failure, the same error or defect its execute Effect produced
 *
 * A failure of the command is reported once with its command name, whatever the middleware does with it.
 * Failing again with that same error adds no second report. A different failure or defect of the middleware is
 * reported as a separate failure after the command's, also with the command name. Without a command failure, a
 * middleware failure is reported like a failed command and stops the command if `next` has not run yet.
 * The command's failure is still reported when the middleware is interrupted, for example because the subscription closes
 *
 * @category Commands
 */
export type PrefixCommandMiddleware<E = never, R = never, M extends MessageCore = Message> = (
    context: PrefixCommandContext<M>,
    next: Effect.Effect<void, unknown>,
) => Effect.Effect<unknown, E, R>

/**
 * Rejection feedback for a command: `"reply"` sends a short explanation, such as the missing argument and the command's
 * usage, the guard's deny reason or the cooldown's remaining time. `"silent"` sends nothing, and the rejection is still
 * logged at Debug. A guard returning false never sends an automatic reply, even with "reply" selected.
 * A function returns an Effect that gives feedback instead, including for false guard denials
 *
 * So that repeated attempts do not make the bot repeat itself, `"reply"` answers an active cooldown key once until its
 * retry time, and a guard denial once per user and command every 5 seconds, measured with the handler's Effect Clock.
 * Argument rejections are always answered. A skipped reply is counted with the rejection and logged at Debug in the
 * commands category. A function is called for every rejection, so it can count attempts and apply its own limit, for
 * example with `retryAtMs`
 *
 * @category Commands
 */
export type PrefixCommandRejectionFeedback<E = never, R = never, M extends MessageCore = Message> =
    | "reply"
    | "silent"
    | ((context: PrefixCommandContext<M>, rejection: PrefixCommandRejection) => Effect.Effect<unknown, E, R>)

/**
 * Prefix and parser configuration with optional Effect feedback when no executable command is selected.
 * `E` names the failures and `R` the services every callback may have. The type parameters after `M` can set them per
 * callback instead, as commands.create does when it infers them
 *
 * @category Commands
 */
export interface PrefixCommandsOptions<
    E = never,
    R = never,
    M extends MessageCore = Message,
    PrefixServices = R,
    RejectServices = R,
    UseServices = R,
    UnmatchedServices = R,
    RejectErrors = E,
    UseErrors = E,
    UnmatchedErrors = E,
    CooldownStoreServices = R,
    CooldownStoreErrors = E,
> extends PrefixCommandParsing<M> {
    /**
     * Prefix text, accepted-prefix list or per-message resolver, which may return an Effect. If several prefixes match,
     * the longest wins. Return undefined to ignore the message. A resolver failure is reported without a command name.
     * A resolver Effect uses the services provided when the router is attached
     */
    readonly prefix:
        | string
        | readonly string[]
        | ((message: M) => PrefixCommandPrefixValue | Effect.Effect<PrefixCommandPrefixValue, unknown, PrefixServices>)
    /**
     * Rejection feedback for commands that do not set their own `onReject`. Omit it to give no feedback, except in
     * runBot, which replies by default. Guards returning false never send an automatic reply
     */
    readonly onReject?: PrefixCommandRejectionFeedback<RejectErrors, RejectServices, M>
    /** Middleware run around every matched command, in order. See PrefixCommandMiddleware */
    readonly use?: readonly PrefixCommandMiddleware<UseErrors, UseServices, M>[]
    /**
     * Default cooldown store used when a command or group cooldown omits its own store.
     * Omit it to use the router's own in-memory store
     */
    readonly cooldownStore?: CooldownStore<CooldownStoreErrors, CooldownStoreServices>
    /**
     * Return an Effect that handles a parser decline, unknown name or group without a subcommand.
     * An unknown name carries a `suggestion` when a registered name is close, and a parser decline carries a `reason` and the command `name` when the parser explained a syntax mistake, such as an unclosed quote from `commands.parseQuoted`.
     * The Effect runs for every such message and anyone can cause that, so a reply sent from it needs the application's own limit, and in a channel shared with other bots the prefix may belong to a command of another bot.
     * Runs in the attachment's captured Effect context and follows subscription interruption, with its success value discarded.
     * Failures and defects use attachment `onError` reporting, without retry or automatic replies.
     * Not called for ignored bot messages or messages without a matching prefix.
     * Returning anything other than an Effect fails dispatch with ConfigurationError
     */
    readonly onUnmatched?: (
        context: PrefixCommandUnmatchedContext<M>,
        unmatched: PrefixCommandUnmatched,
    ) => Effect.Effect<unknown, UnmatchedErrors, UnmatchedServices>
}

/**
 * Storage that checks and reserves a command cooldown in one atomic claim.
 * The application owns persistence and coordination of competing claims, including across processes.
 * A claim can be immediate or return an Effect requiring the handler's services
 *
 * @category Commands
 */
export interface CooldownStore<E = never, R = never> {
    /**
     * Reserve `input.key` for `input.durationMs`, returning a claim directly or through an Effect.
     * The returned Effect runs within command dispatch, preserving the attachment's services and interruption.
     * Only `CooldownAcquired` permits execution. Other claims call optional rejection feedback without waiting or retrying.
     * Malformed claims fail with ConfigurationError. Store failures and defects use subscription error reporting
     */
    claim(input: CommandCooldownRequest): CommandCooldownClaim | Effect.Effect<CommandCooldownClaim, E, R>
    /**
     * Optionally give back a reservation when its command never ran, because a later cooldown of the same invocation was
     * active or failed. The router passes the original request and the acquired claim, at most once per claim.
     * Remove the key only while it still holds that reservation, for example by comparing `claim.retryAtMs`.
     * Without this method the reservation lasts until it expires, so a refused command also uses up its group's cooldown.
     * Failures and defects use subscription error reporting
     */
    releaseClaim?(input: CommandCooldownRequest, claim: CommandCooldownClaim): void | Effect.Effect<void, E, R>
}

/**
 * Limit how often a command executes, per user by default. Claimed after the guards allow execution, all arguments
 * convert and post-parse guards succeed, before executing the handler.
 * A claimed cooldown remains claimed if the handler fails or is interrupted
 *
 * @category Commands
 */
export interface PrefixCommandCooldown<
    E = never,
    R = never,
    S extends CommandArgumentSchema = {},
    M extends MessageCore = Message,
    G = unknown,
> {
    /** Whole milliseconds per claim, from 1 through 2,147,483,647 */
    readonly durationMs: number
    /** Whose invocations share the cooldown: `user` (default), `channel` or `guild` */
    readonly per?: CommandCooldownPer
    /**
     * Reservation store retained by reference. Omit it to inherit an ancestor group's store, the router's
     * `cooldownStore` or the router's own memory store in this process, sized by the router's `cooldowns` option,
     * using the handler's Effect Clock and shared by every router derived from the same create
     */
    readonly store?: CooldownStore<E, R>
    /**
     * Synchronously return a nonempty suffix from the converted context, replacing the one selected by `per`.
     * The router adds the canonical command name or full group path, so aliases share a claim but different parent groups do not.
     * Routers sharing a store also share claims when their command identities and suffixes match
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
export interface PrefixCommandGroupCooldown<E = never, R = never, M extends MessageCore = Message, G = unknown> {
    /** Whole milliseconds per claim, from 1 through 2,147,483,647 */
    readonly durationMs: number
    /** Whose invocations share the cooldown: `user` (default), `channel` or `guild` */
    readonly per?: CommandCooldownPer
    /**
     * Reservation store retained by reference. Omit it to inherit an outer group's store, the router's
     * `cooldownStore` or the router's own memory store
     */
    readonly store?: CooldownStore<E, R>
    /**
     * Synchronously return a nonempty suffix from the command context, replacing the one selected by `per`.
     * The router prefixes the group's canonical path so commands in the group share the claim
     */
    readonly key?: (context: NarrowedCommandContext<PrefixCommandContext<M>, M, G>) => string
}

/**
 * Group identity, help metadata and optional shared guard and cooldown registered with `registerGroup`
 *
 * @category Commands
 */
export interface PrefixCommandGroup<
    E = never,
    R = never,
    M extends MessageCore = Message,
    GuardServices = R,
    CooldownServices = R,
    GuardErrors = E,
    CooldownErrors = E,
    G = unknown,
> extends PrefixCommandGroupDefinition {
    /** One guard or a list of guards run in order before any command in this group executes, outermost group first */
    readonly guard?:
        PrefixCommandGuard<GuardErrors, GuardServices, M> | readonly PrefixCommandGuard<GuardErrors, GuardServices, M>[]
    /** Shared cooldown evaluated outermost group first before the command's own cooldown */
    readonly cooldown?: PrefixCommandGroupCooldown<CooldownErrors, CooldownServices, M, G>
}

/**
 * A prefix command whose application callbacks return Effects rather than promises.
 * Dispatch evaluates its guard, converts arguments, evaluates any `afterParse` guards, claims any cooldown and runs the execution Effect.
 * Callbacks use the attachment's captured services and interruption, without a detached runtime.
 * Registration copies metadata and arguments while retaining callbacks and the cooldown store.
 * `E` describes the failures and `R` the services of execute, and of every other callback by default.
 * The type parameters after `M` can set the services and then the failures of the guards, onReject, cooldown
 * store and `afterParse` separately, as register does when it infers them. Callback failures are reported by the subscription, not by a
 * completed `attach`
 *
 * @category Commands
 */
export interface PrefixCommand<
    E = never,
    R = never,
    S extends CommandArgumentSchema = {},
    M extends MessageCore = Message,
    GuardServices = R,
    RejectServices = R,
    CooldownServices = R,
    GuardErrors = E,
    RejectErrors = E,
    CooldownErrors = E,
    G = unknown,
    AfterParseServices = R,
    AfterParseErrors = E,
> extends PrefixCommandDefinition {
    /** Named positional conversions in property order. Omitted leaves parsed `args` unrestricted and converted `values` empty */
    readonly arguments?: S
    /**
     * One guard or a list of guards, run in order before argument conversion. The first that denies stops the command.
     * Built-in community guards narrow `context.message.guildId` to `string` for `afterParse`, `cooldown.key` and `execute`.
     * Ancestor group guards run first from outermost group to innermost group, followed by these command guards, and help visibility never grants authorization.
     * Non-Effect returns and invalid verdicts fail with ConfigurationError.
     * Failures and defects use subscription error reporting rather than rejection feedback
     */
    readonly guard?:
        PrefixCommandGuard<GuardErrors, GuardServices, M> | readonly PrefixCommandGuard<GuardErrors, GuardServices, M>[]
    /**
     * One post-parse guard or a list of post-parse guards, run in order after argument conversion and before cooldown claims.
     * Receives the converted `values` and any message narrowing from `guard`. The first that denies rejects with `CommandGuardRejected` without consuming a cooldown.
     * Non-Effect returns and invalid verdicts fail with ConfigurationError.
     * Failures and defects use subscription error reporting rather than rejection feedback
     */
    readonly afterParse?:
        | PrefixCommandAfterParseGuard<AfterParseErrors, AfterParseServices, S, M, G>
        | readonly PrefixCommandAfterParseGuard<AfterParseErrors, AfterParseServices, S, M, G>[]
    /**
     * Feedback after a denied guard, rejected arguments or a denied cooldown, overriding the router's `onReject`.
     * A function receives raw context and a safe rejection classification, never partially converted values.
     * Its success value is discarded. Failures and defects use attachment error reporting, without retry.
     * Non-Effect returns fail with ConfigurationError
     */
    readonly onReject?: PrefixCommandRejectionFeedback<RejectErrors, RejectServices, M>
    /** Optional cooldown claim required after the guard, arguments and post-parse guards succeed. Denied claims skip execution */
    readonly cooldown?: PrefixCommandCooldown<CooldownErrors, CooldownServices, S, M, G>
    /**
     * Return the Effect that performs work for this allowed command with fully converted arguments.
     * The subscription runs it in the attachment's context and discards its success value, rather than sending it as a reply.
     * Failures and defects use safe attachment `onError` reporting, without retry or cooldown rollback.
     * Non-Effect returns fail with ConfigurationError. Cooperative Effect work is interrupted when the attachment closes.
     * Synchronous work and promises that ignore cancellation cannot be forcibly stopped
     */
    readonly execute: (
        context: NarrowedCommandContext<PrefixCommandExecutionContext<S, M>, M, G>,
    ) => Effect.Effect<unknown, E, R>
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
        PrefixCommand<
            unknown,
            unknown,
            S[K] extends CommandArgumentSchema ? S[K] : {},
            M,
            unknown,
            unknown,
            unknown,
            unknown,
            unknown,
            unknown,
            G[K & keyof G]
        >,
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
 * The services required by the Effect that callback F returns, or never when F returns no Effect
 *
 * @category Commands
 */
export type EffectRequirements<F> = F extends (...arguments_: never[]) => Effect.Effect<unknown, unknown, infer R>
    ? unknown extends R
        ? never
        : R
    : never

/**
 * The services required by one command's execute, guard, afterParse, onReject and cooldown claim callbacks.
 * Each callback is read by key, so a callback in an optional property, such as `guard?:` in an interface or one
 * spread in conditionally, still adds its services, and each member of a union of commands is read on its own
 *
 * @category Commands
 */
export type CommandRequirements<C> = C extends unknown
    ? | EffectRequirements<C[keyof C & "execute"]>
      // A guard, or each guard in a list
      | (C[keyof C & "guard"] extends infer Guard
            ? Guard extends readonly (infer Each)[]
                ? EffectRequirements<Each>
                : EffectRequirements<Guard>
            : never)
      // A post-parse guard, or each post-parse guard in a list
      | (C[keyof C & "afterParse"] extends infer AfterParse
            ? AfterParse extends readonly (infer Each)[]
                ? EffectRequirements<Each>
                : EffectRequirements<AfterParse>
            : never)
      | EffectRequirements<C[keyof C & "onReject"]>
      // The Effect a cooldown store's claim may return, read from each member of a union such as a claim or an Effect of one
      | (C[keyof C & "cooldown"] extends infer Cooldown
            ? Cooldown extends unknown
                ? Cooldown[keyof Cooldown & "store"] extends infer Store
                    ? Store extends {
                          /** Reservation method, whose returned Effect may require services */
                          readonly claim: (...arguments_: never[]) => infer Claim
                      }
                        ? Claim extends Effect.Effect<unknown, unknown, infer R>
                            ? R
                            : never
                        : never
                    : never
                : never
            : never)
    : never

/**
 * The services required by every command in a registerMany batch, recorded on the returned router
 *
 * @category Commands
 */
export type BatchRequirements<C> = C extends Readonly<Record<string, unknown>> ? CommandRequirements<C[keyof C]> : never

/**
 * Bounded in-memory cooldown reservations for one process, using the caller's Effect Clock wall time.
 * Claim, releaseClaim, sweep and clear return lazy Effects, so storage changes occur only when those Effects run.
 * No background timer, persistence or cross-process coordination is provided
 *
 * @category Commands
 */
export interface MemoryCooldownStore {
    /** Fixed key limit selected when the store is created */
    readonly maxEntries: number
    /** Immediate stored-key count, including expired keys until a full store needs room or a sweep removes them */
    readonly size: number
    /**
     * When run, atomically reserve the key or report its active cooldown.
     * Acquired expiry is the caller Clock's current wall time plus `durationMs`.
     * A new key is never refused for lack of space: A full store removes expired keys first, then the reservation that
     * expires soonest, whose key can then claim again early.
     * Malformed keys or durations are misuse and die with ConfigurationError. Unexpected input getter defects remain in the Effect cause
     */
    claim(input: CommandCooldownRequest): Effect.Effect<CommandCooldownClaim>
    /**
     * Give back an acquired claim before it expires. Does nothing when the claim was not acquired or the key has expired
     * or holds a different reservation. Malformed input is a defect, as in `claim`
     */
    releaseClaim(input: CommandCooldownRequest, claim: CommandCooldownClaim): Effect.Effect<void>
    /** Return an Effect that removes keys expired according to the caller's Effect Clock and produces the number removed, preserving active claims */
    sweep(): Effect.Effect<number>
    /** Return an Effect that forgets this store's reservations, allowing new claims. Does not cancel handlers or clear other stores */
    clear(): Effect.Effect<void>
}

/**
 * Immutable registered commands and groups for attachment to a native client.
 * Registration returns a new router synchronously, leaving earlier routers and attachments unchanged, and throws ConfigurationError for misuse.
 * `R` records services required by registered callbacks, which must be provided when attaching the router.
 * Creating or registering a router does not run its callbacks
 *
 * @category Commands
 */
export interface PrefixCommandRouter<out R = never, in M extends MessageCore = Message> {
    /** Type-only variance marker naming services required when this router is attached */
    readonly __services?: (_: never) => R
    /** Type-only variance marker requiring a compatible message shape when this router is assigned or attached */
    readonly __message?: (message: M) => void
    /** Frozen executable-command information in registration order across groups, without callbacks or resource candidates. Grouped commands include canonical paths */
    readonly commands: readonly PrefixCommandMetadata[]
    /** Frozen plain group metadata in registration order, including empty groups, without group guard callbacks or cooldown stores */
    readonly groups: readonly PrefixCommandGroupMetadata[]
    /**
     * Return all registered commands and groups in registration order as structured frozen metadata, including hidden
     * entries, with `kind: "group"` distinguishing groups from executable commands
     */
    entries(): readonly PrefixCommandMetadata[]
    /**
     * Build frozen help pages locally and synchronously, without sending messages or executing commands.
     * It needs no scope or registered callback services
     *
     * Root help lists immediate commands and groups in sibling registration order.
     * A canonical group selection shows the group and its immediate children, including empty groups, unless include rejects an ancestor.
     * Selecting one command with `command` shows focused help for that executable command, including its description, aliases, usage and detailed argument breakdown with bounds, choices and defaults.
     * Entries show full canonical paths, aliases and descriptions, with `(Group)` marking groups.
     * Commands and groups registered with `hidden: true` never appear, nor does anything inside a hidden group.
     * Selecting a hidden group throws ConfigurationError as for a missing one, and selecting an unknown or hidden command, a group or an excluded command with `command` returns `[]`
     *
     * Schemas generate `<required>`, `[optional]` and `<rest...>` or `[rest...]` syntax unless explicit `usage` overrides it.
     * An empty usage suppresses inferred syntax, and an absent schema adds no argument syntax.
     * A selection that is empty, or whose group or ancestor include rejects, produces `[]`. No prefix resolver, guard, cooldown or handler is evaluated
     *
     * The explicit UTF-16 page limit is respected and pages end between visible characters, so surrogate pairs, flags and base characters with combining marks are not split, but a page can be shorter than the limit and Markdown may still be split. Only a single character longer than the limit is cut, between code points.
     * Page-edge whitespace is trimmed and empty pages are removed, so joining pages does not reconstruct the exact original text.
     * The application chooses which pages to send and how to handle mentions
     *
     * Malformed options, ill-formed text, too-small limits and invalid visibility callbacks throw ConfigurationError.
     * A throwing option getter throws SdkDefect for `commands` with code `application.defect` and the thrown value as its cause, while another unexpected fault uses `sdk.defect`
     */
    help(options: CommandHelpOptions): readonly string[]
    /**
     * Build frozen help pages in an Effect, allowing `options.include` to return an Effect (for example to check
     * permissions or per-guild settings before showing commands).
     * Follows the same selection, formatting, hidden-entry filtering and pagination rules as `router.help`
     */
    filterHelp<E = never, R2 = never>(options: EffectCommandHelpOptions<E, R2>): Effect.Effect<readonly string[], E, R2>
    /**
     * Validate and add a command to a new router, at root or an existing canonical `options.group` path.
     * Copies metadata and arguments, retaining callbacks and the cooldown store without invoking them.
     * The resulting router requires the services of this command's execute, guards, onReject and cooldown store in
     * addition to existing `R` when attached. Each of these may need different services and fail with different errors,
     * and the router requires all of the services.
     * Omitting type arguments infers `arguments`, guard narrowing and per-callback failures and services automatically.
     * Passing `E` and `R2` explicitly, such as `register<AuthError | DbError, Auth | Database>(...)`, instead limits every
     * callback to the failures in `E` and the services in `R2`, and fixes omitted trailing type parameters (`S`, `G` and
     * `AP`) to their defaults. Undeclared `arguments` keys are rejected unless `S` is also passed, and built-in community
     * guards do not narrow `context.message.guildId` when `G` is omitted, so omit type arguments and annotate callbacks
     * when using `arguments` or narrowing guards.
     * Names and aliases must not collide with sibling commands or groups under the router's case policy.
     * Invalid definitions, collisions and missing or alias-only parent paths throw ConfigurationError.
     * A throwing getter throws SdkDefect for `commands` with code `application.defect`, while another unexpected fault uses `sdk.defect`. Earlier routers and active attachments remain unchanged
     */
    register<
        E = never,
        R2 = never,
        const S extends CommandArgumentSchema = {},
        GuardServices = never,
        RejectServices = never,
        CooldownServices = never,
        GuardErrors = never,
        RejectErrors = never,
        CooldownErrors = never,
        const G extends PrefixCommandGuard<unknown, unknown, M> | readonly PrefixCommandGuard<unknown, unknown, M>[] =
            | PrefixCommandGuard<E | GuardErrors, R2 | GuardServices, M>
            | readonly PrefixCommandGuard<E | GuardErrors, R2 | GuardServices, M>[],
        AfterParseServices = never,
        AfterParseErrors = never,
        const AP = unknown,
    >(
        command: Omit<
            PrefixCommand<
                E,
                R2,
                S,
                M,
                NoInfer<R2> | GuardServices,
                NoInfer<R2> | RejectServices,
                NoInfer<R2> | CooldownServices,
                NoInfer<E> | GuardErrors,
                NoInfer<E> | RejectErrors,
                NoInfer<E> | CooldownErrors,
                G,
                NoInfer<R2> | AfterParseServices,
                NoInfer<E> | AfterParseErrors
            >,
            "arguments" | "guard" | "afterParse"
        > & {
            /**
             * Named positional conversions in property order. Omitted leaves parsed `args` unrestricted and converted
             * `values` empty. When `E` and `R2` are passed explicitly without `S`, keys are rejected so `values` cannot
             * silently collapse to `{}`
             */
            readonly arguments?: S & ([keyof NoInfer<S>] extends [never] ? Readonly<Record<string, never>> : unknown)
            /**
             * One guard or a list of guards, run in order before argument conversion. The first that denies stops the command.
             * Built-in community guards narrow `context.message.guildId` to `string` for `afterParse`, `cooldown.key` and `execute`
             */
            readonly guard?: G
            /**
             * One post-parse guard or a list of post-parse guards, run in order after argument conversion and before cooldown claims.
             * Receives the converted `values` and any message narrowing from `guard`. The first that denies rejects with `CommandGuardRejected` without consuming a cooldown
             */
            readonly afterParse?:
                | PrefixCommandAfterParseGuard<
                      [unknown] extends [NoInfer<AP>] ? NoInfer<E> | AfterParseErrors : unknown,
                      [unknown] extends [NoInfer<AP>] ? NoInfer<R2> | AfterParseServices : unknown,
                      S,
                      M,
                      G
                  >
                | readonly PrefixCommandAfterParseGuard<
                      [unknown] extends [NoInfer<AP>] ? NoInfer<E> | AfterParseErrors : unknown,
                      [unknown] extends [NoInfer<AP>] ? NoInfer<R2> | AfterParseServices : unknown,
                      S,
                      M,
                      G
                  >[]
        } & {
            /** Post-parse guard or list captured with its literal type so heterogeneous guards keep distinct errors and services */
            readonly afterParse?: AP
        },
        options?: PrefixCommandRegistrationOptions,
    ): PrefixCommandRouter<
        NoInfer<
            | R
            | R2
            | GuardServices
            | CommandRequirements<{ readonly guard: G }>
            | RejectServices
            | CooldownServices
            | AfterParseServices
            | CommandRequirements<{ readonly afterParse: AP }>
        >,
        M
    >
    /**
     * Validate and add a nonempty keyed command object to one new router, in JavaScript own enumerable string-key order and under one optional parent.
     * Each object key supplies its command name. Set `arguments: {}` to reject positional arguments, or `arguments: undefined` to leave raw args unrestricted.
     * Every definition is snapshotted before registration. Inherited batch keys are ignored.
     * Recognized fields inside each definition are read once, including inherited and non-enumerable fields.
     * If any definition is invalid or any name collides, the call throws
     * ConfigurationError and produces no partially registered router. Earlier routers and attachments remain unchanged.
     * The optional parent is validated and snapshotted once. A throwing getter throws SdkDefect for `commands` with code `application.defect`, while another unexpected fault uses `sdk.defect`.
     * Each entry retains its inferred argument values and narrowed message type, and the returned router records every callback service requirement
     */
    registerMany<
        const S extends Readonly<Record<string, unknown>>,
        const C extends Readonly<
            Record<
                keyof S,
                {
                    /** Argument schema of the command under this key */
                    readonly arguments?: CommandArgumentSchema
                    /** Command callback, whose required services the returned router records */
                    readonly execute: unknown
                }
            >
        >,
        const G extends Readonly<Record<string, unknown>> = {},
    >(
        commands: C &
            PrefixCommandBatch<M, S, G> & {
                readonly [
                    K in NoInfer<C> extends infer Batch ? (Batch extends unknown ? keyof Batch : never) : never
                ]?: Record<
                    NoInfer<C> extends infer Batch
                        ? Batch extends unknown
                            ? Batch[K & keyof Batch] extends infer Entry
                                ? Entry extends unknown
                                    ? Exclude<
                                          keyof Entry,
                                          keyof Omit<
                                              PrefixCommand<unknown, unknown, CommandArgumentSchema, MessageCore>,
                                              "name"
                                          >
                                      >
                                    : never
                                : never
                            : never
                        : never,
                    never
                >
            },
        options?: PrefixCommandRegistrationOptions,
    ): PrefixCommandRouter<R | BatchRequirements<C>, M>
    /**
     * Add a group to a new router, at root or beneath an existing canonical `options.group` path.
     * Register parent groups before children. Groups may declare optional `guard` and `cooldown` hooks that run outermost
     * group first before every command in the group while keeping `router.groups` callback-free metadata.
     * Group names and aliases use fixed whitespace separators at dispatch, before the command parser runs.
     * Invalid metadata, missing parents and sibling name collisions throw ConfigurationError.
     * A throwing getter throws SdkDefect for `commands` with code `application.defect`, while another unexpected fault uses `sdk.defect`. Existing routers keep their data, and the returned router records any services required by group guards or cooldown stores
     */
    registerGroup<
        E = never,
        R2 = never,
        GuardServices = never,
        CooldownServices = never,
        GuardErrors = never,
        CooldownErrors = never,
        const G extends PrefixCommandGuard<unknown, unknown, M> | readonly PrefixCommandGuard<unknown, unknown, M>[] =
            | PrefixCommandGuard<E | GuardErrors, R2 | GuardServices, M>
            | readonly PrefixCommandGuard<E | GuardErrors, R2 | GuardServices, M>[],
    >(
        group: Omit<
            PrefixCommandGroup<
                E,
                R2,
                M,
                NoInfer<R2> | GuardServices,
                NoInfer<R2> | CooldownServices,
                NoInfer<E> | GuardErrors,
                NoInfer<E> | CooldownErrors,
                G
            >,
            "guard"
        > & {
            /** One guard or a list of guards run in order before any command in this group executes, outermost group first */
            readonly guard?: G
        },
        options?: PrefixCommandRegistrationOptions,
    ): PrefixCommandRouter<
        NoInfer<R | R2 | GuardServices | CommandRequirements<{ readonly guard: G }> | CooldownServices>,
        M
    >
    /**
     * Return an Effect that registers this router as one bounded `messageCreate` subscription in the caller's scope.
     * Provide registered callback services `R`, any error-callback services `R2` and any `partitionReady` services `R3` when running this Effect
     *
     * Produces a Subscription after registration, not after connecting the client or completing future command work.
     * Callback failures and defects use subscription `onError` reporting with the command name and full Cause, rather than failing an already completed attachment Effect.
     * A failed onUnmatched callback or custom parser is reported the same way without a command name.
     * The router owns one bounded queue for its `onError` hook, which receives reports one at a time in order, as for client.on.
     * Omitted or undefined settings default to eight concurrent commands and overflow dropOldest, so a burst never stops the router.
     * With `partition`, the option `partitionReady` holds a key's messages until the Effect it returns completes, as for client.on.
     * The held messages wait in the queue without using a concurrent command slot, and a hook that fails or dies reports each waiting message to the router's `onError`, without a command name, and runs no command for it.
     * A throwing `partition` function and an overflow that stops the router are reported to `onError` the same way, in the order the reports arrived. Without an `onError` they go to the client-level `onError` or the log.
     * The option without `partition` is misuse and dies with ConfigurationError.
     * Rejected and unmatched commands are counted and logged at Debug in the commands category.
     * The observe option receives one handler observation per router invocation, including event and command middleware.
     * A matched command supplies its canonical command name, even when a guard denies it or middleware stops it.
     * Reported failures produce outcome failure, interruption produces cancelled, and other completions produce success.
     * A message with no command match still produces an observation without a command name.
     * Only messages a person typed can run commands. Messages from bots are skipped unless `ignoreBots` is false, and so is every message whose type is neither Default nor Reply, such as the notice Fluxer posts with a new thread's name as its content. A message without a type, which Fluxer never sends, counts as typed.
     * Each attachment dispatches independently, so duplicate attachments can execute a command twice
     *
     * Run `subscription.close()` or close the registration scope to detach and interrupt handlers, without shutting down the client.
     * The returned `subscription.waitForClose()` completes after handler finalizers. Work that disables interruption can delay closure.
     * Synchronous work and caller-owned promises that ignore interruption cannot be forcibly stopped
     *
     * The client must use message type `M`. A full-message router cannot attach to a client with omitted fields.
     * Invalid options are misuse and die with ConfigurationError, and a throwing onError getter dies with its thrown value.
     * On a closing or closed client, attach succeeds with an already-closed
     * Subscription whose waitForClose succeeds, and writes a Warn log record with code events.registeredAfterShutdown
     */
    attach<E = never, R2 = never, E2 = E, R3 = R2>(
        client: Client<M>,
        options?: EventHandlerOptions<E, R2, M, E2, R3>,
    ): Effect.Effect<Subscription, never, Scope.Scope | R | R2 | R3>
    /**
     * Dispatch one message directly through this router's prefix matching, middleware, guards, argument conversion,
     * cooldowns and execution without creating a `messageCreate` subscription.
     * Succeeds with true when a registered command matched and ran through dispatch, and false when the message was
     * ignored, had no matching prefix or did not match a registered command.
     * Command, guard, parser, prefix-resolver, cooldown-store and `onUnmatched` failures surface in the Effect error
     * channel or Cause so the caller's own pipeline can handle them
     */
    dispatch(client: Client<M>, message: M): Effect.Effect<boolean, unknown, R>
}

/**
 * Recognize message commands such as `!repeat hello` with `commands` from the package's `/effect` entry point.
 * Creation, registration and help are local and return their result directly, throwing ConfigurationError for misuse.
 * Attachment and memory-store operations return Effects that do nothing until run
 *
 * @category Commands
 */
export interface Commands {
    /**
     * Validate options and create an empty local router, without connecting or subscribing a client.
     * Defaults to full Message typing. Supply MessageCore or the client's SelectedMessage type as `M` for fewer selected fields.
     * Prefix resolvers, parsers, command callbacks and the context client keep the same message type.
     * The router records the services required by its prefix resolver, `onReject`, `use` middleware and `onUnmatched`, but does not require them until attachment.
     * Each of these may need different services and fail with different errors, and the router requires all of the
     * services. All middleware in `use` share one inferred set of services and failures.
     * Passing `E` or `R` explicitly, such as `commands.create<never, Database | Metrics>(...)`, instead limits every
     * callback to the failures in `E` and the services in `R`.
     * Invalid options throw ConfigurationError. A throwing getter throws SdkDefect for `commands` with code `application.defect`, while another unexpected fault uses `sdk.defect`.
     * No prefix resolver, parser or feedback callback runs during creation
     */
    create<
        E = never,
        R = never,
        M extends MessageCore = Message,
        PrefixServices = never,
        RejectServices = never,
        UseServices = never,
        UnmatchedServices = never,
        RejectErrors = never,
        UseErrors = never,
        UnmatchedErrors = never,
        CooldownStoreServices = never,
        CooldownStoreErrors = never,
    >(
        options: PrefixCommandsOptions<
            E,
            R,
            M,
            NoInfer<R> | PrefixServices,
            NoInfer<R> | RejectServices,
            NoInfer<R> | UseServices,
            NoInfer<R> | UnmatchedServices,
            NoInfer<E> | RejectErrors,
            NoInfer<E> | UseErrors,
            NoInfer<E> | UnmatchedErrors,
            NoInfer<R> | CooldownStoreServices,
            NoInfer<E> | CooldownStoreErrors
        >,
    ): PrefixCommandRouter<
        R | PrefixServices | RejectServices | UseServices | UnmatchedServices | CooldownStoreServices,
        M
    >
    /**
     * Synchronously split a suffix with single or double quotes and backslash escapes, preserving original argument text in `rawArgs`.
     * Select with `create({ prefix: "!", parse: commands.parseQuoted })`, since the default splits only on whitespace.
     * Returns undefined for empty input or invalid names, and a `PrefixCommandParseRejection` with a fixed `reason` and the command `name` for an unclosed quote or a trailing escape, which `onUnmatched` receives. For `'a'b`, the single-quote `reason` adds that a quote followed directly by a letter or digit does not close the span. A double quote opens a span anywhere. A single quote opens one only at the start of a word and closes unless a letter or digit follows, so `don't` stays literal and `'Yes', 'No'` is `Yes,` and `No`. Empty quotes produce an empty token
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
     * Create a fresh in-memory cooldown store.
     * Defaults to 10,000 retained keys, or the supplied positive safe integer `maxEntries`. A full store makes room rather
     * than refusing a new key, removing expired keys first and then the reservation that expires soonest.
     * Invalid options throw ConfigurationError. A throwing getter throws SdkDefect for `commands` with code `application.defect`, while another unexpected fault uses `sdk.defect`.
     * Keep the store for reuse in command cooldowns. It has no persistence, scope finalizer or background timer
     */
    memoryCooldowns(options?: MemoryCooldownOptions): MemoryCooldownStore
}

/** Native tools behind the public `commands` namespace, with synchronous local setup and lazy attachment */
export const nativeCommands: Commands = Object.freeze({
    // The router's services are only a type, so one implementation serves every inferred or explicit set of them
    create: (<M extends MessageCore = Message>(options: PrefixCommandsOptions<unknown, unknown, M>) =>
        localSetup(() =>
            freezeRouter(
                new NativePrefixCommandRouterOwner<unknown, M>(
                    new PrefixCommandRegistry<StoredNativeCommand<M>, M, StoredNativeGroupHooks<M>>(
                        options,
                        routerAdapterKeys,
                    ),
                    readCaller(() => snapshotNativeSettings(options)),
                ),
            ),
        )) as Commands["create"],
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
        localSetup(() => nativeMemoryCooldownStore(createMemoryCooldownStore(options))),
})

interface StoredNativeCommand<M extends MessageCore> extends PrefixCommandDefinition {
    readonly guards: readonly PrefixCommandGuard<unknown, unknown, M>[]
    readonly afterParse: readonly PrefixCommandAfterParseGuard<unknown, unknown, CommandArgumentSchema, M>[]
    readonly onReject?: PrefixCommandRejectionFeedback<unknown, unknown, M>
    readonly cooldown?: {
        readonly store?: CooldownStore<unknown, unknown>
        readonly durationMs: number
        readonly per: CommandCooldownPer
        readonly key?: (context: PrefixCommandExecutionContext<CommandArgumentSchema, M>) => string
    }
    readonly execute: (
        context: PrefixCommandExecutionContext<CommandArgumentSchema, M>,
    ) => Effect.Effect<unknown, unknown, unknown>
}

interface StoredNativeGroupHooks<M extends MessageCore> {
    readonly guards: readonly PrefixCommandGuard<unknown, unknown, M>[]
    readonly cooldown?: {
        readonly store?: CooldownStore<unknown, unknown>
        readonly durationMs: number
        readonly per: CommandCooldownPer
        readonly key?: (context: PrefixCommandContext<M>) => string
    }
}

class NativePrefixCommandRouterOwner<out R = never, M extends MessageCore = Message> implements PrefixCommandRouter<
    R,
    M
> {
    readonly #registry: PrefixCommandRegistry<StoredNativeCommand<M>, M, StoredNativeGroupHooks<M>>
    readonly #settings: NativeRouterSettings<M>

    constructor(
        registry: PrefixCommandRegistry<StoredNativeCommand<M>, M, StoredNativeGroupHooks<M>>,
        settings: NativeRouterSettings<M>,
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

    filterHelp<E = never, R2 = never>(
        options: EffectCommandHelpOptions<E, R2>,
    ): Effect.Effect<readonly string[], E, R2> {
        return commandHelpEffect(this.#registry.visibleEntries, options, this.#registry.caseSensitive)
    }

    register(command: unknown, options?: PrefixCommandRegistrationOptions): PrefixCommandRouter<never, M> {
        return localSetup(() =>
            freezeRouter(
                new NativePrefixCommandRouterOwner<never, M>(
                    this.#registry.register(
                        readCaller(() =>
                            snapshotNativeCommand(command as PrefixCommand<unknown, unknown, CommandArgumentSchema, M>),
                        ),
                        options,
                    ),
                    this.#settings,
                ),
            ),
        )
    }

    registerMany<
        const S extends Readonly<Record<string, unknown>>,
        const C extends Readonly<
            Record<
                keyof S,
                {
                    /** Argument schema of the command under this key */
                    readonly arguments?: CommandArgumentSchema
                    /** Command callback, whose required services the returned router records */
                    readonly execute: unknown
                }
            >
        >,
        const G extends Readonly<Record<string, unknown>> = {},
    >(
        commands: C &
            PrefixCommandBatch<M, S, G> & {
                readonly [
                    K in NoInfer<C> extends infer Batch ? (Batch extends unknown ? keyof Batch : never) : never
                ]?: Record<
                    NoInfer<C> extends infer Batch
                        ? Batch extends unknown
                            ? Batch[K & keyof Batch] extends infer Entry
                                ? Entry extends unknown
                                    ? Exclude<
                                          keyof Entry,
                                          keyof Omit<
                                              PrefixCommand<unknown, unknown, CommandArgumentSchema, MessageCore>,
                                              "name"
                                          >
                                      >
                                    : never
                                : never
                            : never
                        : never,
                    never
                >
            },
        options?: PrefixCommandRegistrationOptions,
    ): PrefixCommandRouter<R | BatchRequirements<C>, M> {
        return localSetup(() => {
            const stored = readCaller(() => snapshotNativeCommandBatch(commands))
            return freezeRouter(
                new NativePrefixCommandRouterOwner<R | BatchRequirements<C>, M>(
                    this.#registry.registerMany(stored, options),
                    this.#settings,
                ),
            )
        })
    }

    registerGroup(group: unknown, options?: PrefixCommandRegistrationOptions): PrefixCommandRouter<never, M> {
        return localSetup(() => {
            const { definition, hooks } = readCaller(() => snapshotNativeGroup<M>(group))
            return freezeRouter(
                new NativePrefixCommandRouterOwner<never, M>(
                    this.#registry.registerGroup(definition, options, hooks),
                    this.#settings,
                ),
            )
        })
    }

    attach<E = never, R2 = never, E2 = E, R3 = R2>(
        client: Client<M>,
        options?: EventHandlerOptions<E, R2, M, E2, R3>,
    ): Effect.Effect<Subscription, never, Scope.Scope | R | R2 | R3> {
        const services = clientServices(client)
        const router = this
        return Effect.gen(function* () {
            const onError: unknown = yield* readInput(() => options?.onError)
            if (onError !== undefined && typeof onError !== "function")
                return yield* Effect.die(new ConfigurationError("onError", 'The option "onError" must be a function'))
            // The router's own hook gets one bounded queue in the registration context, so a failed command only
            // enqueues its report and the hook never holds a command slot. client.on never sees onError: The subscription
            // delivers its own reports (partitionReady failures, a throwing partition function, overflow) to this same
            // queue, so every report arrives in order, once
            const hooks =
                services && onError !== undefined
                    ? services.failures.subscriptionQueue(
                          onError as (report: InternalReport) => Effect.Effect<unknown, unknown>,
                          omitRejectionScope(omitOwnedWorker((yield* Effect.context<R2>()) as Context.Context<never>)),
                      )
                    : undefined
            let subscriptionId: string | undefined
            const report =
                services &&
                ((message: M, name: string | undefined, cause: Cause.Cause<unknown>): Effect.Effect<void> =>
                    Effect.withFiber((fiber) => {
                        if (services.failures.endedByShutdown(cause)) return Effect.interrupt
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
                    }))
            const subscription = yield* client.on(
                "messageCreate",
                (message) =>
                    router.#dispatch(client, message, services?.logging, report).pipe(Effect.asVoid) as Effect.Effect<
                        void,
                        E,
                        R
                    >,
                // Reports of the subscription itself, such as a failing partitionReady hook, join the router's queue
                routerSubscriptionOptions(options, hooks) as EventHandlerOptions<never, never, M, E2, R3>,
            )
            subscriptionId = subscription.id
            return subscription
        })
    }

    dispatch(client: Client<M>, message: M): Effect.Effect<boolean, unknown, R> {
        return Effect.suspend(() => {
            try {
                validateDispatchTarget(client, message)
            } catch (error) {
                if (error instanceof ConfigurationError) return Effect.die(error)
                throw error
            }
            return this.#dispatch(client, message, clientServices(client)?.logging, undefined)
        })
    }

    #dispatch<R2>(
        client: Client<M>,
        message: M,
        logger: ClientLogger | undefined,
        report:
            ((message: M, name: string | undefined, cause: Cause.Cause<unknown>) => Effect.Effect<void>) | undefined,
    ): Effect.Effect<boolean, unknown, R | R2> {
        const registry = this.#registry
        const settings = this.#settings
        const services = clientServices(client)
        return dispatchCommand<
            StoredNativeCommand<M>,
            PrefixCommandContext<M>,
            PrefixCommandExecutionContext<CommandArgumentSchema, M>,
            unknown,
            unknown,
            M,
            StoredNativeGroupHooks<M>
        >(registry, message, {
            logger,
            prefix: (resolver, value) =>
                Effect.suspend(() => {
                    const resolved: unknown = resolver(value)
                    return Effect.isEffect(resolved) ? resolved : Effect.succeed(resolved)
                }),
            ...(services === undefined ? {} : { selfId: () => services.selfUserId() }),
            ...(settings.use.length === 0
                ? {}
                : {
                      around: (
                          context: PrefixCommandContext<M>,
                          rest: Effect.Effect<void, unknown, unknown>,
                      ): Effect.Effect<void, unknown, unknown> =>
                          nativeAround(
                              settings.use,
                              context,
                              rest,
                              report && ((cause) => report(message, context.name, cause)),
                          ),
                  }),
            ...(report === undefined
                ? {}
                : {
                      failed: (name: string | undefined, cause: Cause.Cause<unknown>) =>
                          report(message, name, cause) as unknown as Effect.Effect<void>,
                  }),
            context: (match) =>
                Object.freeze({
                    client,
                    message,
                    prefix: match.prefix,
                    name: match.definition.name,
                    ...(match.path === undefined ? {} : { path: match.path }),
                    args: Object.freeze([...match.parse.args]),
                    rawArgs: match.parse.rawArgs,
                    reply: boundNativeReply(client, message),
                    help: (options?: CommandContextHelpOptions) => this.help(contextHelpOptions(options, match.prefix)),
                    paginate: boundNativePaginate(client, message),
                    ask: boundNativeAsk(client, message),
                    confirm: boundNativeConfirm(client, message),
                    sendHelp: <E = never, R2 = never>(options?: EffectCommandContextHelpOptions<E, R2>) =>
                        Effect.suspend(() => {
                            let helpOptionsValue: EffectCommandHelpOptions<E, R2>
                            try {
                                helpOptionsValue = asyncContextHelpOptions(options, match.prefix)
                            } catch (error) {
                                if (error instanceof ConfigurationError) return Effect.fail(error)
                                throw error
                            }
                            return commandHelpEffect(
                                this.#registry.visibleEntries,
                                helpOptionsValue,
                                this.#registry.caseSensitive,
                                true,
                            )
                        }).pipe(
                            Effect.flatMap((pages) => {
                                const sendable = sendableHelp(pages)
                                return sendable instanceof ConfigurationError
                                    ? Effect.fail(sendable)
                                    : boundNativePaginate(client, message)(sendable)
                            }),
                        ),
                }) as PrefixCommandContext<M>,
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
                              const verdict: PrefixCommandGuardResult = yield* nativeCallback(
                                  () => guard(context),
                                  "A native command afterParse guard must return an Effect",
                              )
                              if (verdict !== true) return verdict
                          }
                          return true
                      }),
            unmatched:
                settings.onUnmatched === undefined
                    ? undefined
                    : (match) =>
                          nativeCallback(
                              () =>
                                  settings.onUnmatched!(
                                      Object.freeze({
                                          client,
                                          message,
                                          prefix: match.prefix,
                                          reply: boundNativeReply(client, message),
                                      }),
                                      match.unmatched,
                                  ),
                              "A native command onUnmatched callback must return an Effect",
                          ),
            groupGuard: (group, context) =>
                Effect.gen(function* () {
                    for (const guard of group.hook.guards) {
                        const verdict: PrefixCommandGuardResult = yield* nativeCallback(
                            () => guard(context),
                            "A native command guard must return an Effect",
                        )
                        if (verdict !== true) return verdict
                    }
                    return true
                }),
            guard: (definition, context) =>
                Effect.gen(function* () {
                    for (const guard of definition.guards) {
                        const verdict: PrefixCommandGuardResult = yield* nativeCallback(
                            () => guard(context),
                            "A native command guard must return an Effect",
                        )
                        if (verdict !== true) return verdict
                    }
                    return true
                }),
            feedback: (definition) => resolveFeedbackMode(definition.onReject, settings.onReject),
            reject: (definition, context, rejection, now) => {
                const feedback = definition.onReject ?? settings.onReject
                if (feedback === undefined || feedback === "silent") return Effect.void
                if (feedback === "reply") {
                    const path = context.path ?? [context.name]
                    const metadata = registry.commands.find((command) =>
                        sameCommandPath(command.path ?? [command.name], path),
                    )
                    // The remaining cooldown uses the handler's Clock time, the same Clock that claimed the cooldown
                    const text = rejectionReply(rejection, metadata, context.prefix, now)
                    return text === undefined ? Effect.void : Effect.suspend(() => context.reply(text))
                }
                return nativeCallback(
                    () => feedback(context, rejection),
                    "A native command onReject callback must return an Effect",
                )
            },
            groupCooldown: (group, context, routerStore, groups, groupIndex) =>
                nativeCooldownClaim(
                    group.hook.cooldown,
                    group.path,
                    context,
                    routerStore,
                    resolveCooldownStore(group.hook.cooldown?.store, groups, groupIndex, settings.cooldownStore),
                ),
            cooldown: (definition, context, routerStore, groups) =>
                nativeCooldownClaim(
                    definition.cooldown,
                    context.path ?? definition.name,
                    context,
                    routerStore,
                    resolveCooldownStore(definition.cooldown?.store, groups, groups.length, settings.cooldownStore),
                ),
            execute: (definition, context) =>
                nativeCallback(
                    () => definition.execute(context),
                    "A native command execute callback must return an Effect",
                ),
        }) as Effect.Effect<boolean, unknown, R>
    }
}

type NativeRouterSettings<M extends MessageCore> = SharedRouterAdapterSettings<
    (
        context: PrefixCommandUnmatchedContext<M>,
        unmatched: PrefixCommandUnmatched,
    ) => Effect.Effect<unknown, unknown, unknown>,
    PrefixCommandRejectionFeedback<unknown, unknown, M>,
    PrefixCommandMiddleware<unknown, unknown, M>,
    CooldownStore<unknown, unknown>
>

function snapshotNativeSettings<E, R, M extends MessageCore>(
    options: PrefixCommandsOptions<E, R, M>,
): NativeRouterSettings<M> {
    return snapshotRouterAdapterSettings<
        NonNullable<NativeRouterSettings<M>["onUnmatched"]>,
        PrefixCommandRejectionFeedback<unknown, unknown, M>,
        PrefixCommandMiddleware<unknown, unknown, M>,
        CooldownStore<unknown, unknown>
    >(options)
}

function snapshotNativeGroup<M extends MessageCore>(
    group: unknown,
): { readonly definition: PrefixCommandGroupDefinition; readonly hooks?: StoredNativeGroupHooks<M> } {
    return snapshotStoredGroup<
        PrefixCommandGuard<unknown, unknown, M>,
        NonNullable<StoredNativeGroupHooks<M>["cooldown"]>
    >(group)
}

/**
 * Run middleware in order around the rest of a command. Each stage, including the rest, runs at most once: The first
 * evaluation of a `next` starts it, and repeated or concurrent evaluations wait for that run's exit.
 * The command's failure is reported once with its command name whether middleware recovers from it, rethrows it or
 * replaces it. A different middleware failure is reported after it, and interruption keeps an earlier command failure
 */
function nativeAround<M extends MessageCore>(
    middleware: readonly PrefixCommandMiddleware<unknown, unknown, M>[],
    context: PrefixCommandContext<M>,
    rest: Effect.Effect<void, unknown, unknown>,
    report: ((cause: Cause.Cause<unknown>) => Effect.Effect<void>) | undefined,
): Effect.Effect<void, unknown, unknown> {
    return Effect.suspend(() => {
        let outcome: Exit.Exit<void, unknown> | undefined
        // The latch is set before the stage starts, so a concurrent evaluation waits instead of starting it again
        const once = (stage: Effect.Effect<void, unknown, unknown>): Effect.Effect<void, unknown, unknown> => {
            let latch: Deferred.Deferred<void, unknown> | undefined
            return Effect.suspend(() => {
                if (latch !== undefined) return Deferred.await(latch)
                const started = Deferred.makeUnsafe<void, unknown>()
                latch = started
                return stage.pipe(Effect.onExit((exit) => Deferred.done(started, exit)))
            })
        }
        const last = once(
            rest.pipe(
                Effect.onExit((exit) =>
                    Effect.sync(() => {
                        outcome = exit
                    }),
                ),
            ),
        )
        const chain = middleware.reduceRight<Effect.Effect<void, unknown, unknown>>(
            (next, step) =>
                once(
                    nativeCallback(
                        // The rest keeps the attachment context, so middleware sees it as needing no further services
                        () => step(context, next as Effect.Effect<void, unknown>),
                        "Native command middleware must return an Effect",
                    ).pipe(Effect.asVoid),
                ),
            last,
        )
        const settle = settleAroundCommand(
            () => outcome,
            (middlewareCause, commandCause) =>
                middlewareCause === commandCause || primaryError(middlewareCause) === primaryError(commandCause),
            report,
        )
        return chain.pipe(
            Effect.exit,
            Effect.flatMap((exit) => settle.finish(Exit.isSuccess(exit) ? undefined : exit.cause)),
            Effect.onExit(() => settle.saved),
        )
    })
}

function snapshotNativeCommand<E, R, S extends CommandArgumentSchema, M extends MessageCore, G>(
    command: PrefixCommand<E, R, S, M, unknown, unknown, unknown, unknown, unknown, unknown, G, unknown, unknown>,
    keyedName?: string,
): StoredNativeCommand<M> {
    return snapshotStoredCommand<
        StoredNativeCommand<M>["execute"],
        PrefixCommandGuard<unknown, unknown, M>,
        PrefixCommandAfterParseGuard<unknown, unknown, CommandArgumentSchema, M>,
        PrefixCommandRejectionFeedback<unknown, unknown, M>,
        NonNullable<StoredNativeCommand<M>["cooldown"]>
    >(command, keyedName)
}

function snapshotNativeCommandBatch<M extends MessageCore>(
    commands: Readonly<Record<string, unknown>>,
): readonly StoredNativeCommand<M>[] {
    return snapshotStoredCommandBatch(commands, (value, name) =>
        snapshotNativeCommand(value as PrefixCommand<unknown, unknown, CommandArgumentSchema, M>, name),
    )
}

function boundNativeReply<M extends MessageCore>(client: Client<M>, message: M): PrefixCommandContext<M>["reply"] {
    return (input, options) => client.messages.reply(message, input, options)
}

function boundNativePaginate<M extends MessageCore>(
    client: Client<M>,
    message: M,
): PrefixCommandContext<M>["paginate"] {
    return (pages, options) =>
        client.messages.paginate(message.channelId, pages, askerPageOptions(options, message.author.id))
}

function boundNativeAsk<M extends MessageCore>(client: Client<M>, message: M): PrefixCommandContext<M>["ask"] {
    return <A>(input: MessageInput | MessageBuilder<true> | string, options?: AskOptions<A>) =>
        client.messages.ask<A>(message.channelId, input, askerTextOptions<AskOptions<A>>(options, message.author.id))
}

function boundNativeConfirm<M extends MessageCore>(client: Client<M>, message: M): PrefixCommandContext<M>["confirm"] {
    return (input, options) =>
        client.messages.confirm(message.channelId, input, askerPageOptions(options, message.author.id))
}

function nativeCooldownClaim<M extends MessageCore>(
    cooldown:
        | {
              readonly store?: CooldownStore<unknown, unknown>
              readonly durationMs: number
              readonly per: CommandCooldownPer
              readonly key?: (context: PrefixCommandExecutionContext<CommandArgumentSchema, M>) => string
          }
        | undefined,
    namespace: string | readonly string[],
    context: PrefixCommandExecutionContext<CommandArgumentSchema, M>,
    routerStore: LocalMemoryCooldownStore,
    store: CooldownStore<unknown, unknown> | undefined,
): Effect.Effect<CooldownAttempt<unknown, unknown> | undefined, unknown, unknown> {
    if (cooldown === undefined) return Effect.succeed(undefined)
    return Effect.suspend(() =>
        Effect.succeed(cooldown.key?.(context) ?? cooldownSuffix(cooldown.per, context.message)),
    ).pipe(
        Effect.flatMap((key) => configurationEffect(() => cooldownRequest(namespace, key, cooldown.durationMs))),
        Effect.flatMap((request) => {
            const claim: Effect.Effect<unknown, unknown, unknown> =
                store === undefined
                    ? Clock.clockWith((clock) =>
                          configurationEffect(() => {
                              const claimed = routerStore.claim(request, clock.currentTimeMillisUnsafe())
                              if (claimed._tag === "Failure") throw claimed.error
                              return claimed.value
                          }),
                      )
                    : Effect.suspend(() => {
                          const claimed = store.claim(request)
                          return Effect.isEffect(claimed) ? claimed : Effect.succeed(claimed)
                      })
            return Effect.map(claim, (value) => ({
                key: request.key,
                claim: value,
                release: (acquired) =>
                    Effect.suspend((): Effect.Effect<unknown, unknown, unknown> => {
                        if (store === undefined) return Effect.sync(() => routerStore.release(request, acquired))
                        const released = store.releaseClaim?.(request, acquired)
                        return Effect.isEffect(released) ? released : Effect.void
                    }),
            }))
        }),
    )
}

function nativeMemoryCooldownStore(owner: LocalMemoryCooldownStore): MemoryCooldownStore {
    return Object.freeze({
        maxEntries: owner.maxEntries,
        get size() {
            return owner.size
        },
        claim: (input: CommandCooldownRequest) =>
            Clock.clockWith((clock) =>
                suspendMarked(() => {
                    const result = owner.claim(
                        readCaller(() => snapshotClaimInput(input)),
                        clock.currentTimeMillisUnsafe(),
                    )
                    return result._tag === "Success" ? Effect.succeed(result.value) : Effect.die(result.error)
                }),
            ),
        releaseClaim: (input: CommandCooldownRequest, claim: CommandCooldownClaim) =>
            suspendMarked(() => {
                const result = owner.release(
                    readCaller(() => snapshotClaimInput(input)),
                    claim,
                )
                return result._tag === "Success" ? Effect.void : Effect.die(result.error)
            }),
        sweep: () => Clock.clockWith((clock) => Effect.sync(() => owner.sweep(clock.currentTimeMillisUnsafe()))),
        clear: () => Effect.sync(() => owner.clear()),
    })
}

function freezeRouter<R, M extends MessageCore>(
    router: NativePrefixCommandRouterOwner<R, M>,
): PrefixCommandRouter<R, M> {
    return Object.freeze(router)
}

function nativeCallback<A, E, R>(
    callback: () => Effect.Effect<A, E, R>,
    message: string,
): Effect.Effect<A, ConfigurationError | E, R> {
    return Effect.suspend(() => {
        const value: unknown = callback()
        return Effect.isEffect(value) ? value : Effect.fail(new ConfigurationError("command", message))
    }) as Effect.Effect<A, ConfigurationError | E, R>
}

/**
 * Create the native router a runBot commands option describes, registering its keyed commands or its register callback.
 * Rejections are answered with `onReject: "reply"` unless the option selects other feedback.
 * Bot-authored messages are skipped as the runBot ignoreBots setting says, unless the option sets its own ignoreBots.
 * Misuse throws ConfigurationError. A register callback's own throw becomes ApplicationError naming `runBot commands`
 */
export function nativeBotRouter<M extends MessageCore>(
    options: unknown,
    ignoreBots: boolean,
): PrefixCommandRouter<unknown, M> {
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
    } = options as Record<string, unknown>
    const router = nativeCommands.create<unknown, unknown, M>({
        ...settings,
        ignoreBots: settings.ignoreBots ?? ignoreBots,
        onReject: settings.onReject ?? "reply",
    } as unknown as PrefixCommandsOptions<unknown, unknown, M>)
    if (typeof definitions === "function") {
        const registered: unknown = registerCallback(() => (definitions as (router: unknown) => unknown)(router))
        if (!(registered instanceof NativePrefixCommandRouterOwner))
            throw new ConfigurationError("commands", "A commands register callback must return the registered router", {
                hint: "Return the new router that router.register returns, because routers are immutable",
            })
        return registered as PrefixCommandRouter<unknown, M>
    }
    return router.registerMany(definitions as never) as PrefixCommandRouter<unknown, M>
}
