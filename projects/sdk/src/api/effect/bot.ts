import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import type * as Redacted from "effect/Redacted"
import type * as Scope from "effect/Scope"
import {
    readIgnoreBots,
    reportBotFailure,
    runBotCore,
    skipsBotMessage,
    snapshotBotCommandDelivery,
    snapshotBotEvents,
    standaloneBotLogger,
    validateBotClientOptions,
    validateRunOptions,
} from "#sdk/internal/bot-runner"
import { ApplicationError, ConfigurationError, type ConnectError } from "#sdk/errors"
import { failures, keepConvertedFailures, mapFailureCause } from "#sdk/internal/effect-failures"
import { CriticalWorkerStoppedError, type RunBotOptions } from "#sdk/bot-runner"
import { EventOverflowError, type SendError } from "#sdk/message-errors"
import type { MessageBuilder } from "#sdk/builders"
import type { Message, MessageCore, MessageFields, SelectedMessage, ReplyInput } from "#sdk/messages"
import type { HandlerOptions, EventContext, EventMap, EventName } from "#sdk/events"
import type { CommandArgumentDescriptor, CommandArgumentSchema } from "#sdk/command-arguments"
import type {
    NarrowedCommandContext,
    PrefixCommandDefinition,
    PrefixCommandGuardResult,
    PrefixCommandMetadata,
    PrefixCommandParsing,
    PrefixCommandPrefixValue,
    PrefixCommandRegistrationOptions,
    PrefixCommandRejection,
    PrefixCommandUnmatched,
} from "#sdk/commands"
import {
    nativeBotRouter,
    type BatchRequirements,
    type CommandRequirements,
    type CooldownStore,
    type PrefixCommand,
    type PrefixCommandContext,
    type PrefixCommandCooldown,
    type PrefixCommandExecutionContext,
    type PrefixCommandGroup,
    type PrefixCommandGroupCooldown,
    type PrefixCommandRouter,
    type PrefixCommandUnmatchedContext,
} from "#sdk/native-commands"
import { type ClientOptions, type Client, createClient } from "./client.js"
import { type FailureReport } from "./failures.js"
import { type Subscription, type EventHandlerOptions } from "./events.js"
import type { RequestOptions } from "#sdk/client"

/**
 * Give a bot handler its event payload, client and EventContext. The messageCreate context also provides
 * `message` as an alias for the payload and `reply`, which uses the client's native messages.reply operation.
 * The reply Effect sends only when executed and retains its normal SendError and interruption behavior
 *
 * @category Client and lifecycle
 */
export type BotEventContext<K extends EventName, M extends MessageCore = Message, State = void> = {
    /** The payload delivered by the named gateway event */
    readonly event: EventMap<M>[K]
    /** The client owned by this bot run. Do not retain it after the run stops */
    readonly client: Client<M>
    /** How the client received this event, the EventContext a client.on handler receives. Its sessionEpoch tells which
     * shard session the event belongs to, its receipt orders events by arrival, and its previous holds the enabled
     * cache's snapshot from before a change or removal
     */
    readonly context: EventContext<K, M>
} & ([State] extends [void]
    ? {}
    : {
          /** Value produced by the bot's setup Effect before the gateway connected */
          readonly state: State
      }) &
    (K extends "messageCreate"
        ? {
              /** The messageCreate payload, identical to event */
              readonly message: M
              /** Build a native reply Effect targeting this message. A string is sent as the content, and a ready MessageBuilder is built automatically. Executing it can fail with SendError */
              readonly reply: (
                  input: ReplyInput | MessageBuilder<true> | string,
                  options?: RequestOptions,
              ) => Effect.Effect<M, SendError>
          }
        : {})

/**
 * A native runBot event handler
 *
 * @category Client and lifecycle
 */
export type BotEventHandler<
    K extends EventName,
    E = never,
    R = never,
    M extends MessageCore = Message,
    State = void,
> = (context: BotEventContext<K, M, State>) => Effect.Effect<unknown, E, R>

/** A native runBot event handler with its own delivery settings.
 * Omitted settings use the runBot defaults: Overflow dropOldest, concurrency 8 for messageCreate or a partitioned handler and 1 otherwise,
 * and the client.on queue limits
 *
 * @category Client and lifecycle
 */
export interface BotEventOptions<
    K extends EventName,
    E = never,
    R = never,
    M extends MessageCore = Message,
    State = void,
> extends HandlerOptions<EventMap<M>[K]> {
    /** Called for each event */
    readonly handler: BotEventHandler<K, E, R, M, State>
    /** Receive this handler's failures instead of the client-level onError */
    readonly onError?: (report: FailureReport) => Effect.Effect<unknown, E, R>
    /** Hold the events of a partition key until its own setup is done, as the client.on option partitionReady does.
     * Valid only together with partition, otherwise runBot dies with ConfigurationError before any client exists
     */
    readonly partitionReady?: (key: string) => Effect.Effect<unknown, E, R>
}

/** One optional handler per event, as a function or an object with a handler and delivery settings.
 * By default, a full queue drops the oldest waiting events, logs a Warn record and counts the drop, and the bot keeps
 * running. With a partition, the overflow option's rule decides which event is dropped. Set overflow to "dropNewest" to
 * drop the arriving event instead, or to "stop" to stop the bot with CriticalWorkerStoppedError.
 * By default, messageCreate and partitioned handlers run up to eight callbacks at a time, and other handlers run one at
 * a time. A failed handler is reported with its original Cause without stopping the bot
 *
 * @category Client and lifecycle
 */
export type BotEvents<E = never, R = never, M extends MessageCore = Message, State = void> = {
    /** Handler for messageCreate events, receiving the incoming message and a native reply Effect helper */
    readonly messageCreate?:
        | ((
              context: {
                  /** The messageCreate payload delivered by the gateway */
                  readonly event: M
                  /** The client owned by this bot run. Do not retain it after the run stops */
                  readonly client: Client<M>
                  /** How the client received this event, the EventContext a client.on handler receives */
                  readonly context: EventContext<"messageCreate", M>
                  /** The messageCreate payload, identical to event */
                  readonly message: M
                  /** Build a native reply Effect targeting this message */
                  readonly reply: (
                      input: ReplyInput | MessageBuilder<true> | string,
                      options?: RequestOptions,
                  ) => Effect.Effect<M, SendError>
              } & ([State] extends [void]
                  ? {}
                  : {
                        /** Value produced by the bot's setup Effect before the gateway connected */
                        readonly state: State
                    }),
          ) => Effect.Effect<unknown, E, R>)
        | (HandlerOptions<M> & {
              /** Called for each messageCreate event */
              readonly handler: (
                  context: {
                      /** The messageCreate payload delivered by the gateway */
                      readonly event: M
                      /** The client owned by this bot run. Do not retain it after the run stops */
                      readonly client: Client<M>
                      /** How the client received this event, the EventContext a client.on handler receives */
                      readonly context: EventContext<"messageCreate", M>
                      /** The messageCreate payload, identical to event */
                      readonly message: M
                      /** Build a native reply Effect targeting this message */
                      readonly reply: (
                          input: ReplyInput | MessageBuilder<true> | string,
                          options?: RequestOptions,
                      ) => Effect.Effect<M, SendError>
                  } & ([State] extends [void]
                      ? {}
                      : {
                            /** Value produced by the bot's setup Effect before the gateway connected */
                            readonly state: State
                        }),
              ) => Effect.Effect<unknown, E, R>
              /** Receive this handler's failures instead of the client-level onError */
              readonly onError?: (report: FailureReport) => Effect.Effect<unknown, E, R>
              /** Hold the events of a partition key until its own setup is done, as the client.on option partitionReady does.
               * Valid only together with partition, otherwise runBot dies with ConfigurationError before any client exists
               */
              readonly partitionReady?: (key: string) => Effect.Effect<unknown, E, R>
          })
        | undefined
} & {
    readonly [K in Exclude<EventName, "messageCreate">]?:
        | ((
              context: {
                  /** The payload delivered by the named gateway event */
                  readonly event: EventMap<M>[K]
                  /** The client owned by this bot run. Do not retain it after the run stops */
                  readonly client: Client<M>
                  /** How the client received this event, the EventContext a client.on handler receives */
                  readonly context: EventContext<K, M>
              } & ([State] extends [void]
                  ? {}
                  : {
                        /** Value produced by the bot's setup Effect before the gateway connected */
                        readonly state: State
                    }),
          ) => Effect.Effect<unknown, E, R>)
        | (HandlerOptions<EventMap<M>[K]> & {
              /** Called for each event */
              readonly handler: (
                  context: {
                      /** The payload delivered by the named gateway event */
                      readonly event: EventMap<M>[K]
                      /** The client owned by this bot run. Do not retain it after the run stops */
                      readonly client: Client<M>
                      /** How the client received this event, the EventContext a client.on handler receives */
                      readonly context: EventContext<K, M>
                  } & ([State] extends [void]
                      ? {}
                      : {
                            /** Value produced by the bot's setup Effect before the gateway connected */
                            readonly state: State
                        }),
              ) => Effect.Effect<unknown, E, R>
              /** Receive this handler's failures instead of the client-level onError */
              readonly onError?: (report: FailureReport) => Effect.Effect<unknown, E, R>
              /** Hold the events of a partition key until its own setup is done, as the client.on option partitionReady does.
               * Valid only together with partition, otherwise runBot dies with ConfigurationError before any client exists
               */
              readonly partitionReady?: (key: string) => Effect.Effect<unknown, E, R>
          })
        | undefined
}

/**
 * The keyed-command constraint the native runBot infers command services from: Each entry's optional argument schema and callback
 *
 * @category Commands
 */
export type BotCommandEntries<S> = Readonly<
    Record<
        keyof S,
        {
            /** Argument schema of the command under this key */
            readonly arguments?: CommandArgumentSchema
            /** Command callback, whose required services runBot adds to its own requirements */
            readonly execute: unknown
        }
    >
>

/**
 * The services required by the router-level callbacks and router-builder callbacks of a runBot commands option O: A
 * prefix resolver, onReject, each use middleware, onUnmatched, onError, partitionReady and any commands router callback.
 * The functions runBot, defineBot and createTestBot add them to their own requirements. A text prefix, a reply setting
 * such as onReject "reply", and a callback that returns no Effect or requires no services require nothing
 *
 * @category Commands
 */
export type BotCommandCallbackServices<O> =
    // Each member of a union of options is read on its own, so a callback that only some members have still counts
    O extends unknown
        ? | (
                | O[keyof O & ("prefix" | "onReject" | "onUnmatched" | "onError" | "partitionReady")]
                | (O[keyof O & "use"] & readonly unknown[])[number] extends infer Callback
                ? Callback extends (...args: never[]) => infer Returned
                    ? Returned extends Effect.Effect<unknown, unknown, infer R>
                        ? unknown extends R
                            ? never
                            : R
                        : never
                    : never
                : never)
          | (O[keyof O & "commands"] extends infer Commands
                ? Commands extends (...args: never[]) => infer Returned
                    ? Returned extends {
                          /** Registered command metadata exposed by the returned router */
                          readonly commands: readonly PrefixCommandMetadata[]
                          /** Type-only carrier of accumulated router services */
                          readonly __services?: (_: never) => infer R
                      }
                        ? unknown extends R
                            ? never
                            : R
                        : never
                    : unknown extends Commands
                      ? never
                      : Commands extends Readonly<Record<string, unknown>>
                        ? BatchRequirements<Commands> extends infer BR
                            ? unknown extends BR
                                ? never
                                : BR
                            : never
                        : never
                : never)
          | (O[keyof O & "cooldownStore"] extends infer Store
                ? Store extends {
                      /** Reservation method, whose returned Effect may require services */
                      readonly claim: (...args: never[]) => infer Claim
                  }
                    ? Claim extends Effect.Effect<unknown, unknown, infer R>
                        ? unknown extends R
                            ? never
                            : R
                        : never
                    : never
                : never)
        : never

/**
 * Effect-native command or event context extended with the typed `state` value produced by a bot's `setup` Effect.
 * When `State` is `void`, the context is unchanged
 *
 * @category Commands
 */
export type WithNativeBotState<Context, State> = [State] extends [void]
    ? Context
    : Context & {
          /** Value produced by the bot's setup Effect before the gateway connected */
          readonly state: State
      }

/**
 * Intersect the non-`undefined` message refinements narrowed by one or more guards on an Effect `defineBot` / `runBot`
 * router
 *
 * @category Commands
 */
export type NativeBotGuardNarrow<N> = [Exclude<N, undefined>] extends [never]
    ? unknown
    : unknown extends Exclude<N, undefined>
      ? unknown
      : (Exclude<N, undefined> extends unknown ? (value: Exclude<N, undefined>) => void : never) extends (
              value: infer I,
          ) => void
        ? I
        : never

/**
 * Effect-native prefix command guard used with `defineBot` / `runBot` whose context carries `context.state` from
 * `setup`
 *
 * @category Commands
 */
export type NativeBotStateGuard<E, R, M extends MessageCore, State, Narrow = unknown> = {
    (context: WithNativeBotState<PrefixCommandContext<M>, State>): Effect.Effect<PrefixCommandGuardResult, E, R>
    /** Type-only marker naming message properties guaranteed when this guard allows execution */
    readonly __message?: Narrow
}

/**
 * Effect-native prefix command router passed to a `defineBot` / `runBot` router-builder callback, carrying the inferred
 * `setup` `State` onto `context.state` across command guards, cooldown keys, rejection handlers and execution Effects
 *
 * @category Commands
 */
export type NativeBotCommandRouter<R = never, M extends MessageCore = Message, State = void> = [State] extends [void]
    ? PrefixCommandRouter<R, M>
    : unknown extends State
      ? PrefixCommandRouter<R, M>
      : Omit<PrefixCommandRouter<R, M>, "register" | "registerMany" | "registerGroup"> & {
            /** Validate and add one command whose guards, cooldown key, rejection handler and execute Effect receive `context.state` */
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
                N = unknown,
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
                        { readonly __message?: NativeBotGuardNarrow<NoInfer<N>> },
                        NoInfer<R2> | AfterParseServices,
                        NoInfer<E> | AfterParseErrors
                    >,
                    "arguments" | "guard" | "afterParse" | "onReject" | "cooldown" | "execute"
                > & {
                    readonly arguments?: S &
                        ([keyof NoInfer<S>] extends [never] ? Readonly<Record<string, never>> : unknown)
                    readonly guard?:
                        | NativeBotStateGuard<GuardErrors, GuardServices, M, State, N>
                        | readonly NativeBotStateGuard<GuardErrors, GuardServices, M, State, N>[]
                    readonly afterParse?:
                        | ((
                              context: WithNativeBotState<
                                  NarrowedCommandContext<
                                      PrefixCommandExecutionContext<S, M>,
                                      M,
                                      { readonly __message?: NativeBotGuardNarrow<NoInfer<N>> }
                                  >,
                                  State
                              >,
                          ) => Effect.Effect<
                              PrefixCommandGuardResult,
                              [unknown] extends [NoInfer<AP>] ? NoInfer<E> | AfterParseErrors : unknown,
                              [unknown] extends [NoInfer<AP>] ? NoInfer<R2> | AfterParseServices : unknown
                          >)
                        | readonly ((
                              context: WithNativeBotState<
                                  NarrowedCommandContext<
                                      PrefixCommandExecutionContext<S, M>,
                                      M,
                                      { readonly __message?: NativeBotGuardNarrow<NoInfer<N>> }
                                  >,
                                  State
                              >,
                          ) => Effect.Effect<
                              PrefixCommandGuardResult,
                              [unknown] extends [NoInfer<AP>] ? NoInfer<E> | AfterParseErrors : unknown,
                              [unknown] extends [NoInfer<AP>] ? NoInfer<R2> | AfterParseServices : unknown
                          >)[]
                    readonly onReject?:
                        | "reply"
                        | "silent"
                        | ((
                              context: WithNativeBotState<PrefixCommandContext<M>, State>,
                              rejection: PrefixCommandRejection,
                          ) => Effect.Effect<unknown, NoInfer<E> | RejectErrors, NoInfer<R2> | RejectServices>)
                    readonly cooldown?: Omit<
                        PrefixCommandCooldown<
                            NoInfer<E> | CooldownErrors,
                            NoInfer<R2> | CooldownServices,
                            S,
                            M,
                            { readonly __message?: NativeBotGuardNarrow<NoInfer<N>> }
                        >,
                        "key"
                    > & {
                        readonly key?: (
                            context: WithNativeBotState<
                                NarrowedCommandContext<
                                    PrefixCommandExecutionContext<S, M>,
                                    M,
                                    { readonly __message?: NativeBotGuardNarrow<NoInfer<N>> }
                                >,
                                State
                            >,
                        ) => string
                    }
                    readonly execute: (
                        context: WithNativeBotState<
                            NarrowedCommandContext<
                                PrefixCommandExecutionContext<S, M>,
                                M,
                                { readonly __message?: NativeBotGuardNarrow<NoInfer<N>> }
                            >,
                            State
                        >,
                    ) => Effect.Effect<unknown, E, R2>
                } & {
                    readonly afterParse?: AP
                },
                options?: PrefixCommandRegistrationOptions,
            ): NativeBotCommandRouter<
                NoInfer<
                    | R
                    | R2
                    | GuardServices
                    | RejectServices
                    | CooldownServices
                    | AfterParseServices
                    | CommandRequirements<{ readonly afterParse: AP }>
                >,
                M,
                State
            >
            /** Validate and add a record of commands keyed by name whose Effects receive `context.state` */
            registerMany<
                const S extends Readonly<Record<string, unknown>>,
                const C extends BotCommandEntries<S>,
                const G extends Readonly<Record<string, unknown>> = {},
            >(
                commands: C & {
                    readonly [K in keyof S]: Omit<PrefixCommandDefinition, "name" | "arguments"> & {
                        readonly arguments?: {
                            readonly [A in keyof S[K]]: S[K][A] extends CommandArgumentDescriptor
                                ? S[K][A]
                                : CommandArgumentDescriptor
                        }
                        readonly guard?:
                            | NativeBotStateGuard<unknown, unknown, M, State>
                            | readonly NativeBotStateGuard<unknown, unknown, M, State>[]
                        readonly afterParse?:
                            | ((
                                  context: WithNativeBotState<
                                      NarrowedCommandContext<
                                          PrefixCommandExecutionContext<
                                              S[K] extends CommandArgumentSchema ? S[K] : {},
                                              M
                                          >,
                                          M,
                                          { readonly __message?: NativeBotGuardNarrow<NoInfer<G[K & keyof G]>> }
                                      >,
                                      State
                                  >,
                              ) => Effect.Effect<PrefixCommandGuardResult, unknown, unknown>)
                            | readonly ((
                                  context: WithNativeBotState<
                                      NarrowedCommandContext<
                                          PrefixCommandExecutionContext<
                                              S[K] extends CommandArgumentSchema ? S[K] : {},
                                              M
                                          >,
                                          M,
                                          { readonly __message?: NativeBotGuardNarrow<NoInfer<G[K & keyof G]>> }
                                      >,
                                      State
                                  >,
                              ) => Effect.Effect<PrefixCommandGuardResult, unknown, unknown>)[]
                        readonly onReject?:
                            | "reply"
                            | "silent"
                            | ((
                                  context: WithNativeBotState<PrefixCommandContext<M>, State>,
                                  rejection: PrefixCommandRejection,
                              ) => Effect.Effect<unknown, unknown, unknown>)
                        readonly cooldown?: Omit<
                            PrefixCommandCooldown<
                                unknown,
                                unknown,
                                S[K] extends CommandArgumentSchema ? S[K] : {},
                                M,
                                { readonly __message?: NativeBotGuardNarrow<NoInfer<G[K & keyof G]>> }
                            >,
                            "key"
                        > & {
                            readonly key?: (
                                context: WithNativeBotState<
                                    NarrowedCommandContext<
                                        PrefixCommandExecutionContext<
                                            S[K] extends CommandArgumentSchema ? S[K] : {},
                                            M
                                        >,
                                        M,
                                        { readonly __message?: NativeBotGuardNarrow<NoInfer<G[K & keyof G]>> }
                                    >,
                                    State
                                >,
                            ) => string
                        }
                        readonly execute: (
                            context: WithNativeBotState<
                                NarrowedCommandContext<
                                    PrefixCommandExecutionContext<S[K] extends CommandArgumentSchema ? S[K] : {}, M>,
                                    M,
                                    { readonly __message?: NativeBotGuardNarrow<NoInfer<G[K & keyof G]>> }
                                >,
                                State
                            >,
                        ) => Effect.Effect<unknown, unknown, unknown>
                    }
                } & {
                    readonly [K in keyof G]?: {
                        readonly guard?: { readonly __message?: G[K] } | readonly { readonly __message?: G[K] }[]
                    }
                },
                options?: PrefixCommandRegistrationOptions,
            ): NativeBotCommandRouter<R | BatchRequirements<C>, M, State>
            /** Validate and add a command group whose guards and cooldown key receive `context.state` */
            registerGroup<
                E = never,
                R2 = never,
                GuardServices = never,
                CooldownServices = never,
                GuardErrors = never,
                CooldownErrors = never,
                N = unknown,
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
                        { readonly __message?: NativeBotGuardNarrow<NoInfer<N>> }
                    >,
                    "guard" | "cooldown"
                > & {
                    readonly guard?:
                        | NativeBotStateGuard<GuardErrors, GuardServices, M, State, N>
                        | readonly NativeBotStateGuard<GuardErrors, GuardServices, M, State, N>[]
                    readonly cooldown?: Omit<
                        PrefixCommandGroupCooldown<
                            NoInfer<E> | CooldownErrors,
                            NoInfer<R2> | CooldownServices,
                            M,
                            { readonly __message?: NativeBotGuardNarrow<NoInfer<N>> }
                        >,
                        "key"
                    > & {
                        readonly key?: (
                            context: WithNativeBotState<
                                NarrowedCommandContext<
                                    PrefixCommandContext<M>,
                                    M,
                                    { readonly __message?: NativeBotGuardNarrow<NoInfer<N>> }
                                >,
                                State
                            >,
                        ) => string
                    }
                },
                options?: PrefixCommandRegistrationOptions,
            ): NativeBotCommandRouter<NoInfer<R | R2 | GuardServices | CooldownServices>, M, State>
        }

/**
 * Prefix commands for the native runBot: The router options of commands.create, the commands themselves, an optional
 * failure hook and the delivery settings of the router's attach. The services that router-level callbacks, such as a
 * prefix resolver, onUnmatched and middleware, require and those of each command are added to the bot's requirements,
 * so they must be provided when the bot runs. The router is attached before the gateway starts and closed when the bot stops.
 * The delivery settings concurrency, partition, partitionReady, overflow, maxPendingMessages, maxPendingBytes and hungHandlerMs are passed to attach
 * unchanged and checked before any client exists. Omitted settings keep the attach defaults: Eight commands at a time
 * and overflow dropOldest, so a burst drops the oldest waiting message with a Warn record. With a partition, the overflow
 * option's rule decides which message is dropped. With overflow "stop", a full queue fails the bot with
 * CriticalWorkerStoppedError.
 * Unlike commands.create, runBot replies to a rejected command by default, such as one with a missing argument, as
 * `onReject: "reply"` does. Set `onReject: "silent"` to send no reply, or a function to give custom feedback.
 * An unset ignoreBots follows the runBot ignoreBots setting
 *
 * @category Commands
 */
export interface BotCommandsOptions<
    M extends MessageCore = Message,
    S extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
    C extends BotCommandEntries<S> = BotCommandEntries<S>,
    RouterServices = never,
    ReadyServices = never,
    CallbackServices = never,
    G extends Readonly<Record<string, unknown>> = {},
    State = void,
>
    extends PrefixCommandParsing<M>, HandlerOptions<M> {
    /**
     * Prefix text, accepted-prefix list or per-message resolver, which may return an Effect. If several prefixes match,
     * the longest wins. Return undefined to ignore the message. A resolver failure is reported without a command name.
     * A resolver Effect uses the services provided when the router is attached
     */
    readonly prefix:
        | string
        | readonly string[]
        | ((
              message: M,
          ) => PrefixCommandPrefixValue | Effect.Effect<PrefixCommandPrefixValue, unknown, CallbackServices>)
    /**
     * Rejection feedback for commands that do not set their own `onReject`. Omit it to give no feedback, except in
     * runBot, which replies by default. Guards returning false never send an automatic reply
     */
    readonly onReject?:
        | "reply"
        | "silent"
        | ((
              context: PrefixCommandContext<M> &
                  ([State] extends [void]
                      ? {}
                      : {
                            /** Value produced by the bot's setup Effect before the gateway connected */
                            readonly state: State
                        }),
              rejection: PrefixCommandRejection,
          ) => Effect.Effect<unknown, unknown, CallbackServices>)
    /** Middleware run around every matched command, in order. Receives `state` when the bot's setup Effect produces a value */
    readonly use?: readonly ((
        context: PrefixCommandContext<M> &
            ([State] extends [void]
                ? {}
                : {
                      /** Value produced by the bot's setup Effect before the gateway connected */
                      readonly state: State
                  }),
        next: Effect.Effect<void, unknown>,
    ) => Effect.Effect<unknown, unknown, CallbackServices>)[]
    /**
     * Default cooldown store used when a command or group cooldown omits its own store.
     * Omit it to use the router's own in-memory store
     */
    readonly cooldownStore?: CooldownStore<unknown, CallbackServices>
    /**
     * Return an Effect that handles a parser decline, unknown name or group without a subcommand.
     * Receives `state` when the bot's setup Effect produces a value
     */
    readonly onUnmatched?: (
        context: PrefixCommandUnmatchedContext<M> &
            ([State] extends [void]
                ? {}
                : {
                      /** Value produced by the bot's setup Effect before the gateway connected */
                      readonly state: State
                  }),
        unmatched: PrefixCommandUnmatched,
    ) => Effect.Effect<unknown, unknown, CallbackServices>
    /**
     * Commands keyed by name, such as `{ ping: { execute: ({ reply }) => reply("Pong") } }`, or a callback that
     * receives the empty router and returns it with registrations, for groups or commands built elsewhere.
     * The callback runs synchronously when the runBot Effect runs. Invalid registrations and a return value other than
     * the registered router are misuse and die with ConfigurationError. Any other throw from the callback creates no
     * client, and runBot fails with ApplicationError whose source is "runBot commands" and whose cause is the thrown value
     */
    readonly commands:
        | (C & {
              readonly [K in keyof S]: Omit<PrefixCommandDefinition, "name" | "arguments"> & {
                  /** Argument schema for the command under this key. Omit it to leave positional arguments unrestricted.
                   * Each descriptor is checked on its own, so a mistake such as an unknown type is reported on that descriptor
                   */
                  readonly arguments?: {
                      readonly [A in keyof S[K]]: S[K][A] extends CommandArgumentDescriptor
                          ? S[K][A]
                          : CommandArgumentDescriptor
                  }
                  /** One guard or a list of guards, run in order before argument conversion, receiving setup state when present */
                  readonly guard?:
                      | {
                            (
                                context: PrefixCommandContext<M> &
                                    ([State] extends [void]
                                        ? {}
                                        : {
                                              /** Value produced by the bot's setup Effect before the gateway connected */
                                              readonly state: State
                                          }),
                            ): Effect.Effect<PrefixCommandGuardResult, unknown, unknown>
                            /** Type-only marker naming message properties guaranteed when this guard allows execution */
                            readonly __message?: unknown
                        }
                      | readonly {
                            (
                                context: PrefixCommandContext<M> &
                                    ([State] extends [void]
                                        ? {}
                                        : {
                                              /** Value produced by the bot's setup Effect before the gateway connected */
                                              readonly state: State
                                          }),
                            ): Effect.Effect<PrefixCommandGuardResult, unknown, unknown>
                            /** Type-only marker naming message properties guaranteed when this guard allows execution */
                            readonly __message?: unknown
                        }[]
                  /** One post-parse guard or a list of post-parse guards, receiving converted values and setup state when present */
                  readonly afterParse?:
                      | ((
                            context: NarrowedCommandContext<
                                PrefixCommandExecutionContext<S[K] extends CommandArgumentSchema ? S[K] : {}, M>,
                                M,
                                G[K & keyof G]
                            > &
                                ([State] extends [void]
                                    ? {}
                                    : {
                                          /** Value produced by the bot's setup Effect before the gateway connected */
                                          readonly state: State
                                      }),
                        ) => Effect.Effect<PrefixCommandGuardResult, unknown, unknown>)
                      | readonly ((
                            context: NarrowedCommandContext<
                                PrefixCommandExecutionContext<S[K] extends CommandArgumentSchema ? S[K] : {}, M>,
                                M,
                                G[K & keyof G]
                            > &
                                ([State] extends [void]
                                    ? {}
                                    : {
                                          /** Value produced by the bot's setup Effect before the gateway connected */
                                          readonly state: State
                                      }),
                        ) => Effect.Effect<PrefixCommandGuardResult, unknown, unknown>)[]
                  /** Feedback after a denied guard, rejected arguments or a denied cooldown claim, receiving setup state when present */
                  readonly onReject?:
                      | "reply"
                      | "silent"
                      | ((
                            context: PrefixCommandContext<M> &
                                ([State] extends [void]
                                    ? {}
                                    : {
                                          /** Value produced by the bot's setup Effect before the gateway connected */
                                          readonly state: State
                                      }),
                            rejection: PrefixCommandRejection,
                        ) => Effect.Effect<unknown, unknown, unknown>)
                  /** Optional reservation required after the guards, arguments and post-parse guards succeed */
                  readonly cooldown?: Omit<
                      PrefixCommandCooldown<
                          unknown,
                          unknown,
                          S[K] extends CommandArgumentSchema ? S[K] : {},
                          M,
                          G[K & keyof G]
                      >,
                      "key"
                  > & {
                      /** Synchronously return a nonempty suffix from the converted context and setup state when present */
                      readonly key?: (
                          context: NarrowedCommandContext<
                              PrefixCommandExecutionContext<S[K] extends CommandArgumentSchema ? S[K] : {}, M>,
                              M,
                              G[K & keyof G]
                          > &
                              ([State] extends [void]
                                  ? {}
                                  : {
                                        /** Value produced by the bot's setup Effect before the gateway connected */
                                        readonly state: State
                                    }),
                      ) => string
                  }
                  /** Perform application work after the command is allowed and all arguments convert, receiving setup state when present */
                  readonly execute: (
                      context: NarrowedCommandContext<
                          PrefixCommandExecutionContext<S[K] extends CommandArgumentSchema ? S[K] : {}, M>,
                          M,
                          G[K & keyof G]
                      > &
                          ([State] extends [void]
                              ? {}
                              : {
                                    /** Value produced by the bot's setup Effect before the gateway connected */
                                    readonly state: State
                                }),
                  ) => Effect.Effect<unknown, unknown, unknown>
              }
          } & {
              readonly [K in keyof G]?: {
                  /** Guard or guard list captured with its literal type so built-in community guards narrow `context.message` */
                  readonly guard?: G[K]
              }
          } & {
              /** Rejects function values on the batch branch so a malformed router callback fails typechecking */
              readonly [Symbol.hasInstance]?: never
          } & {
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
          })
        | ((
              router: NativeBotCommandRouter<never, M, State>,
          ) => NativeBotCommandRouter<RouterServices, M, State> | PrefixCommandRouter<RouterServices, M>)
    /** Receive command failures, and the reports of the router's own subscription, instead of the client-level onError,
     * as the router attach option does. Those are a failing partitionReady hook, a throwing partition function and an
     * overflow that stops the router (overflow "stop"). With overflow dropOldest, a full queue only writes a Warn record
     * and produces no report
     */
    readonly onError?: (report: FailureReport) => Effect.Effect<unknown, unknown, CallbackServices>
    /** Hold the commands of a partition key until its own setup is done, as the client.on option partitionReady does for
     * event handlers. Valid only together with partition, otherwise runBot dies with ConfigurationError before any client exists.
     * Before the first waiting message of a key starts, the SDK calls the hook with the key and runs its Effect with the
     * services available when runBot runs. The key's messages stay in the queue without using one of the concurrent
     * command slots until the Effect completes, while other keys keep running, and the held messages count toward
     * maxPendingMessages and maxPendingBytes. A hook that fails or dies reports every waiting message of that key to the
     * onError option of the commands, like a throwing partition function does, without a command name, and those
     * messages run no command.
     * The services the hook requires are added to the bot's requirements
     */
    readonly partitionReady?: (key: string) => Effect.Effect<unknown, unknown, ReadyServices>
}

/**
 * Configure one Effect bot with client settings, optional stop signals, event handlers, prefix commands, startup work and teardown work.
 * The token accepts an unvalidated environment value, a Redacted string or an Effect Config when passed to runBot. A missing or blank value is not misuse: Once the other options
 * are valid, the bot fails with ConfigurationError. Client settings, including messageFields and cache callbacks, retain their native semantics.
 * Handlers and commands are registered when the Effect runs, before the gateway starts.
 * Reports before client creation use the configured logging settings and mask the normalized token, including a token
 * enclosed in matching quotes. If an option getter throws, readable token, logging and reportFailure settings are retained
 * independently for reporting. Unreadable logging uses the native default output, and unreadable reportFailure enables reporting
 *
 * @category Client and lifecycle
 */
export type BotOptions<
    EventError = never,
    EventServices = never,
    OptionsError = never,
    OptionsServices = never,
    F extends MessageFields | undefined = undefined,
    ShardingIdentifyServices = never,
    ShardingLoadServices = never,
    ShardingSaveServices = never,
    State = void,
> = ClientOptions<
    OptionsError,
    OptionsServices,
    F,
    ShardingIdentifyServices,
    ShardingLoadServices,
    ShardingSaveServices
> &
    RunBotOptions & {
        /** Event handlers registered before the gateway starts and closed when the bot stops.
         * Pass a function, or an object with a handler and its own delivery settings.
         * By default messageCreate and partitioned handlers run up to 8 callbacks at a time and other events 1, and a full
         * queue drops the oldest waiting event with a Warn record instead of stopping the bot. With a partition, the
         * overflow option's rule decides which event is dropped.
         * Bot-authored messageCreate and messageUpdate events skip these handlers unless ignoreBots is false
         */
        readonly events?: BotEvents<EventError, EventServices, SelectedMessage<F>, State>
        /**
         * Skip messageCreate and messageUpdate events whose author is a bot, including this bot's own messages, before they
         * reach the events handlers or prefix commands. Defaults to true, so a reply cannot trigger its own handler.
         * Set false for a bridge or logging bot that handles every message, and check message.author.isBot where needed.
         * Prefix commands follow the same setting unless commands.ignoreBots sets its own.
         * A value other than a boolean is misuse and dies with ConfigurationError
         */
        readonly ignoreBots?: boolean
        /** Prefix commands registered and attached before the gateway starts. See BotCommandsOptions */
        readonly commands?: BotCommandsOptions<
            SelectedMessage<F>,
            Readonly<Record<string, unknown>>,
            BotCommandEntries<Readonly<Record<string, unknown>>>,
            never,
            never,
            never,
            {},
            State
        >
        /**
         * Startup work after events and commands are registered and before the gateway connects, such as extra
         * subscriptions in the bot's Scope. The bot connects only after the Effect succeeds, so no handler runs before
         * setup finishes. A non-undefined value produced by the Effect is exposed as `state` on event handler contexts,
         * command contexts and the second argument to teardown.
         * A failure stops the bot before connecting, and runBot fails with ApplicationError whose source is
         * "runBot setup" and whose cause is the original failure, such as the GuildOperationError of a failed read.
         * A defect or interruption stops the bot with that cause unchanged. Passed inline to runBot, the Effect's other
         * services are added to the bot's requirements.
         * The Effect runs in the bot's Scope, so its finalizers run and fibers it forks into that Scope are interrupted when
         * the bot stops, after its client has shut down. A forked fiber's failure is not reported, so start delayed,
         * repeating and background work with client.schedule instead: A requested stop lets its running work finish
         * within drainMs, and a failure reaches onError or the log. The default API instead passes setup an AbortSignal
         * that aborts when the bot begins stopping
         */
        readonly setup?: (
            client: Client<SelectedMessage<F>>,
        ) => Effect.Effect<[State] extends [void] ? unknown : State, unknown, Scope.Scope>
        /**
         * Cleanup work run once after `client.shutdown({ drainMs })` finishes whenever a client was created, even if setup or
         * client.run failed, was interrupted or stopped on a signal.
         * When setup produces a state value, teardown receives it as its second argument, or undefined when setup failed or
         * was interrupted before succeeding.
         * Use it to close databases, flush metrics or release external handles after every handler has finished or stopped.
         * The Effect runs in its own Scope, which closes before runBot exits, so its finalizers run during teardown.
         * A failure becomes ApplicationError with source `"runBot teardown"`, without hiding an earlier fatal failure or
         * defect. A defect remains a defect. Passed inline to runBot, the Effect's other services are added to the bot's requirements
         */
        readonly teardown?: [State] extends [void]
            ? (client: Client<SelectedMessage<F>>) => Effect.Effect<unknown, unknown, Scope.Scope>
            : (client: Client<SelectedMessage<F>>, state?: State) => Effect.Effect<unknown, unknown, Scope.Scope>
    }

/**
 * The services required by one runBot event handler H, including its onError and partitionReady hooks
 *
 * @category Client and lifecycle
 */
export type HandlerServices<H> = H extends (...args: never[]) => Effect.Effect<unknown, unknown, infer R>
    ? R
    : H extends {
            /** Event handler of an options-object entry */
            readonly handler: (...args: never[]) => Effect.Effect<unknown, unknown, infer R>
            /** Optional failure hook of an options-object entry */
            readonly onError?: infer Hook
            /** Optional partition readiness hook of an options-object entry */
            readonly partitionReady?: infer Ready
        }
      ? | R
        | (Hook extends (...args: never[]) => Effect.Effect<unknown, unknown, infer R2> ? R2 : never)
        | (Ready extends (...args: never[]) => Effect.Effect<unknown, unknown, infer R3> ? R3 : never)
      : never

/**
 * The services required by every handler in a runBot events object, which runBot adds to its own requirements.
 * Omitted events require no services
 *
 * @category Client and lifecycle
 */
export type BotEventServices<Events> =
    // Each member of a union of event maps is read on its own, so handlers present on only some members still count
    Events extends unknown
        ? {
              [K in keyof Events]-?: HandlerServices<NonNullable<Events[K]>> extends infer R
                  ? unknown extends R
                      ? never
                      : R
                  : never
          }[keyof Events]
        : never

interface SetupStateRef {
    ready: boolean
    value: unknown
}

function attachSetupState<T extends object>(context: T, stateRef: SetupStateRef): T {
    return stateRef.ready && stateRef.value !== undefined
        ? Object.freeze({ ...context, state: stateRef.value })
        : context
}

function readOnlyProxy<T extends object>(source: T, get: (property: string | symbol) => unknown): T {
    return new Proxy(Object.create(null) as T, {
        get: (_target, property) => get(property),
        ownKeys: () => Reflect.ownKeys(source),
        has: (_target, property) => Reflect.has(source, property),
        getPrototypeOf: () => Reflect.getPrototypeOf(source),
        getOwnPropertyDescriptor: (_target, property) => {
            const descriptor = Reflect.getOwnPropertyDescriptor(source, property)
            return descriptor === undefined ? undefined : { ...descriptor, configurable: true }
        },
    })
}

function wrapFirstArgCallback(
    fn: (...args: unknown[]) => unknown,
    stateRef: SetupStateRef,
): (...args: unknown[]) => unknown {
    return (context: unknown, ...rest: unknown[]) =>
        fn(typeof context === "object" && context !== null ? attachSetupState(context, stateRef) : context, ...rest)
}

function wrapCallbackOrList(value: unknown, stateRef: SetupStateRef): unknown {
    if (typeof value === "function") return wrapFirstArgCallback(value as (...args: unknown[]) => unknown, stateRef)
    if (!Array.isArray(value)) return value
    const copy: unknown[] = []
    copy.length = value.length
    for (let index = 0; index < value.length; index += 1) {
        if (!(index in value)) continue
        const item: unknown = value[index]
        copy[index] =
            typeof item === "function" ? wrapFirstArgCallback(item as (...args: unknown[]) => unknown, stateRef) : item
    }
    return copy
}

function wrapCooldown(cooldown: unknown, stateRef: SetupStateRef): unknown {
    if (typeof cooldown !== "object" || cooldown === null || Array.isArray(cooldown)) return cooldown
    return readOnlyProxy(cooldown, (property) => {
        const value: unknown = Reflect.get(cooldown, property, cooldown)
        if (property === "key" && typeof value === "function")
            return wrapFirstArgCallback(value as (...args: unknown[]) => unknown, stateRef)
        return value
    })
}

function wrapCommandEntry(entry: unknown, stateRef: SetupStateRef): unknown {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry
    return readOnlyProxy(entry, (property) => {
        const value: unknown = Reflect.get(entry, property, entry)
        if (property === "execute" || property === "onReject")
            return typeof value === "function"
                ? wrapFirstArgCallback(value as (...args: unknown[]) => unknown, stateRef)
                : value
        if (property === "guard" || property === "afterParse") return wrapCallbackOrList(value, stateRef)
        if (property === "cooldown") return wrapCooldown(value, stateRef)
        return value
    })
}

function wrapCommandGroup(group: unknown, stateRef: SetupStateRef): unknown {
    if (typeof group !== "object" || group === null || Array.isArray(group)) return group
    return readOnlyProxy(group, (property) => {
        const value: unknown = Reflect.get(group, property, group)
        if (property === "guard") return wrapCallbackOrList(value, stateRef)
        if (property === "cooldown") return wrapCooldown(value, stateRef)
        return value
    })
}

function wrapCommandBatch(batch: unknown, stateRef: SetupStateRef): unknown {
    if (typeof batch !== "object" || batch === null || Array.isArray(batch)) return batch
    return readOnlyProxy(batch, (property) => wrapCommandEntry(Reflect.get(batch, property, batch), stateRef))
}

const unwrappedCommandRouters = new WeakMap<object, object>()

function wrapCommandRouter(router: object, stateRef: SetupStateRef): object {
    const proxy = readOnlyProxy(router, (property) => {
        const value: unknown = Reflect.get(router, property, router)
        if (typeof value !== "function") return value
        if (property === "register")
            return (command: unknown, options?: unknown) =>
                wrapCommandRouter(
                    (value as (c: unknown, o?: unknown) => object).call(
                        router,
                        wrapCommandEntry(command, stateRef),
                        options,
                    ),
                    stateRef,
                )
        if (property === "registerMany")
            return (batch: unknown, options?: unknown) =>
                wrapCommandRouter(
                    (value as (b: unknown, o?: unknown) => object).call(
                        router,
                        wrapCommandBatch(batch, stateRef),
                        options,
                    ),
                    stateRef,
                )
        if (property === "registerGroup")
            return (group: unknown, options?: unknown) =>
                wrapCommandRouter(
                    (value as (g: unknown, o?: unknown) => object).call(
                        router,
                        wrapCommandGroup(group, stateRef),
                        options,
                    ),
                    stateRef,
                )
        return (value as (...args: unknown[]) => unknown).bind(router)
    })
    unwrappedCommandRouters.set(proxy, router)
    return proxy
}

function wrapBotCommands(commands: unknown, stateRef: SetupStateRef): unknown {
    if (typeof commands !== "object" || commands === null || Array.isArray(commands)) return commands
    return readOnlyProxy(commands, (property) => {
        const value: unknown = Reflect.get(commands, property, commands)
        if (property === "use") return Array.isArray(value) ? wrapCallbackOrList(value, stateRef) : value
        if (property === "onReject" || property === "onUnmatched")
            return typeof value === "function"
                ? wrapFirstArgCallback(value as (...args: unknown[]) => unknown, stateRef)
                : value
        if (property === "commands") {
            if (typeof value === "function")
                return (router: object) => {
                    const result: unknown = (value as (r: object) => unknown)(wrapCommandRouter(router, stateRef))
                    return typeof result === "object" && result !== null
                        ? (unwrappedCommandRouters.get(result) ?? result)
                        : result
                }
            return wrapCommandBatch(value, stateRef)
        }
        return value
    })
}

/** A native bot's checked event handlers, command router and callbacks, read once before any client exists */
interface PreparedNativeBot {
    readonly entries: ReturnType<typeof snapshotBotEvents>
    /** Whether bot-authored messageCreate and messageUpdate events skip the handlers */
    readonly skipBots: boolean
    readonly router: PrefixCommandRouter<unknown, Message> | undefined
    readonly onError: ((report: FailureReport) => Effect.Effect<unknown, unknown, never>) | undefined
    /** The command router's delivery settings, passed to its attach unchanged */
    readonly delivery: Readonly<Record<string, unknown>> | undefined
    readonly setup: ((client: Client) => Effect.Effect<unknown, unknown, unknown>) | undefined
    /** A commands register callback's own failure, returned once the other options are checked */
    readonly commandsFailure: ApplicationError | undefined
}

/** Read and check a native bot's events, commands and setup callback. Misuse throws ConfigurationError */
function prepareNativeBot(
    options: {
        readonly events: unknown
        readonly ignoreBots: unknown
        readonly commands: unknown
        readonly setup: unknown
    },
    stateRef: SetupStateRef,
): PreparedNativeBot {
    const { events, ignoreBots, commands, setup } = options
    if (setup !== undefined && typeof setup !== "function")
        throw new ConfigurationError("configuration", 'The option "setup" must be a function')
    const entries = snapshotBotEvents(events)
    const skipBots = readIgnoreBots(ignoreBots)
    let router: PrefixCommandRouter<unknown, Message> | undefined
    let commandsFailure: ApplicationError | undefined
    try {
        router =
            commands === undefined
                ? undefined
                : nativeBotRouter<Message>(
                      (setup === undefined ? commands : wrapBotCommands(commands, stateRef)) as never,
                      skipBots,
                  )
    } catch (error) {
        // A register callback's own failure is an application outcome, failed once the other options are checked
        if (!(error instanceof ApplicationError)) throw error
        commandsFailure = error
    }
    const onError = (commands as { readonly onError?: unknown } | undefined)?.onError
    if (onError !== undefined && typeof onError !== "function")
        throw new ConfigurationError("onError", 'The option "commands.onError" must be a function')
    return {
        entries,
        skipBots,
        router,
        onError: onError as PreparedNativeBot["onError"],
        delivery: commands === undefined ? undefined : snapshotBotCommandDelivery(commands as object),
        setup: setup as PreparedNativeBot["setup"],
        commandsFailure,
    }
}

/** Register a native bot's event handlers and command router on a client in the current Scope, as runBot does */
function registerNativeBot(
    client: Client,
    prepared: PreparedNativeBot,
    stateRef: SetupStateRef,
): Effect.Effect<readonly Subscription[], never, Scope.Scope> {
    return Effect.gen(function* () {
        const subscriptions: Subscription[] = []
        for (const { event, handler, options } of prepared.entries)
            subscriptions.push(
                yield* client.on(
                    event,
                    (payload, context) =>
                        skipsBotMessage(event, payload, prepared.skipBots)
                            ? Effect.void
                            : (
                                  handler as (
                                      context: BotEventContext<EventName>,
                                  ) => Effect.Effect<unknown, unknown, unknown>
                              )(
                                  Object.freeze({
                                      event: payload,
                                      client,
                                      context,
                                      ...(stateRef.ready && stateRef.value !== undefined
                                          ? { state: stateRef.value }
                                          : {}),
                                      ...(event === "messageCreate"
                                          ? {
                                                message: payload,
                                                reply: (
                                                    input: ReplyInput | MessageBuilder<true> | string,
                                                    options?: RequestOptions,
                                                ) => client.messages.reply(payload as Message, input, options),
                                            }
                                          : {}),
                                  }) as BotEventContext<EventName>,
                              ),
                    options as EventHandlerOptions<unknown, unknown>,
                ),
            )
        if (prepared.router !== undefined)
            subscriptions.push(
                yield* prepared.router.attach(client, {
                    ...prepared.delivery,
                    ...(prepared.onError === undefined ? {} : { onError: prepared.onError }),
                } as EventHandlerOptions<unknown, never>),
            )
        return subscriptions
    }) as Effect.Effect<readonly Subscription[], never, Scope.Scope>
}

/** Run a native bot's setup once. A failure becomes ApplicationError with source "runBot setup", and defects stay defects */
function nativeBotSetup(
    client: Client,
    setup: PreparedNativeBot["setup"],
    stateRef: SetupStateRef,
): Effect.Effect<void, ApplicationError, Scope.Scope> {
    if (setup === undefined) return Effect.void
    return Effect.suspend(() => {
        const result: unknown = setup(client)
        return Effect.isEffect(result)
            ? result
            : Effect.die(new ConfigurationError("configuration", 'The option "setup" must return an Effect'))
    }).pipe(
        // A setup failure, such as a failed read, is an application outcome. Defects stay defects, and the failure
        // channel holds application values, so failures Effect turned into defects also stay as raised
        mapFailureCause(keepConvertedFailures, (error) => new ApplicationError("runBot setup", error)),
        Effect.tap((value) =>
            Effect.sync(() => {
                stateRef.value = value
                stateRef.ready = true
            }),
        ),
        Effect.asVoid,
    ) as Effect.Effect<void, ApplicationError, Scope.Scope>
}

/** Run a native bot's teardown once after client.shutdown finishes. A failure becomes ApplicationError with source "runBot teardown", and defects stay defects */
function nativeBotTeardown(
    client: Client,
    teardown: ((client: Client, state?: unknown) => Effect.Effect<unknown, unknown, unknown>) | undefined,
    stateRef: SetupStateRef,
): Effect.Effect<void, ApplicationError, Scope.Scope> {
    if (teardown === undefined) return Effect.void
    return Effect.suspend(() => {
        const result: unknown =
            stateRef.ready && stateRef.value !== undefined ? teardown(client, stateRef.value) : teardown(client)
        return Effect.isEffect(result)
            ? result
            : Effect.die(new ConfigurationError("teardown", 'The option "teardown" must return an Effect'))
    }).pipe(
        mapFailureCause(keepConvertedFailures, (error) => new ApplicationError("runBot teardown", error)),
        Effect.asVoid,
    ) as Effect.Effect<void, ApplicationError, Scope.Scope>
}

/** Split runBot options once into runner settings and client settings. A throwing getter throws its value */
function readNativeBotOptions(options: BotOptions<unknown, unknown, unknown, unknown> & { readonly layer?: unknown }) {
    const {
        events,
        ignoreBots,
        commands,
        setup,
        teardown,
        signal,
        processSignals,
        reportFailure,
        drainMs,
        layer,
        ...clientOptions
    } = options
    return {
        events,
        ignoreBots,
        commands,
        setup,
        teardown,
        signal,
        processSignals,
        reportFailure,
        drainMs,
        layer,
        clientOptions,
    }
}

/** Recover each reporting setting independently after an option getter throws, without replacing that original defect */
function readNativeBotReportingOptions(options: BotOptions<unknown, unknown, unknown, unknown>) {
    const clientOptions: Record<string, unknown> = {}
    let reportFailure: unknown
    for (const key of ["token", "logging", "reportFailure"] as const) {
        try {
            const value = options[key]
            if (key === "reportFailure") reportFailure = value
            else clientOptions[key] = value
        } catch {
            // allow-silent: An unreadable reporting setting falls back independently, preserving the original option defect
        }
    }
    return { clientOptions, reportFailure }
}

/**
 * End a native run on misuse or a throwing option getter before any client exists. The error is a defect in the
 * native API, and it is reported like any failure that stops the bot, logged once and setting process.exitCode to 1
 * unless reportFailure is false, because nothing else shows a defect when the application only runs the Effect
 */
function misuse(error: unknown, clientOptions: Readonly<Record<string, unknown>>, reportFailure: unknown) {
    return reportBotFailure(
        Exit.die(error),
        standaloneBotLogger(clientOptions, true),
        reportFailure === false ? { reportFailure } : {},
    ).pipe(Effect.andThen(Effect.die(error)))
}

/**
 * Register runBot events and commands on a test client in the current Scope, with the same checks, contexts and
 * registration as runBot, returning the setup Effect that the test client runs before it connects. Used by the
 * Effect testing entry point. Misuse dies with ConfigurationError, and a commands register callback's own
 * failure fails with its ApplicationError
 */
export function installNativeTestBot(
    client: Client,
    options: {
        readonly events?: unknown
        readonly ignoreBots?: unknown
        readonly commands?: unknown
        readonly setup?: unknown
    },
): Effect.Effect<Effect.Effect<void, ApplicationError, Scope.Scope>, ApplicationError, Scope.Scope> {
    return Effect.suspend(() => {
        const stateRef: SetupStateRef = { ready: false, value: undefined }
        let prepared: PreparedNativeBot
        try {
            prepared = prepareNativeBot(
                {
                    events: options.events,
                    ignoreBots: options.ignoreBots,
                    commands: options.commands,
                    setup: options.setup,
                },
                stateRef,
            )
        } catch (error) {
            return Effect.die(error)
        }
        if (prepared.commandsFailure !== undefined) return Effect.fail(prepared.commandsFailure)
        return registerNativeBot(client, prepared, stateRef).pipe(
            Effect.as(nativeBotSetup(client, prepared.setup, stateRef)),
        )
    })
}

/**
 * Define a bot's runBot options without its token, so a module can export them for both runBot and createTestBot from
 * the Effect testing entry point.
 * Returns the same object unchanged, without copying, reading or validating it. The runBot and createTestBot functions check the
 * options when their Effects run, as they do for an inline object.
 * The function exists for type inference: Command arguments keep their declared types, such as a text argument's value
 * as a string, a non-void setup Effect value flows into event handlers, commands and teardown as typed `state`, and
 * handlers, router callbacks and prefix resolvers keep their own error and service types, which runBot
 * and createTestBot add to their requirements. An object annotated with BotOptions loses both. TypeScript rejects a token here, so the program passes
 * it to runBot, usually from an environment variable or Effect Config
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import { defineBot, runBot } from "@neontechspace/fluxerly/effect"
 *
 * // A test imports bot and passes it to createTestBot from @neontechspace/fluxerly/effect/testing
 * export const bot = defineBot({
 *     commands: {
 *         prefix: "!",
 *         commands: {
 *             greet: {
 *                 arguments: { name: { type: "text", rest: true } },
 *                 execute: ({ reply, values }) => reply(`Hello, ${values.name}!`),
 *             },
 *         },
 *     },
 * })
 *
 * // Running this file starts the bot, while importing it from a test does not
 * if (import.meta.main)
 *     await Effect.runPromiseExit(runBot({ token: process.env.FLUXER_BOT_TOKEN, processSignals: true, ...bot }))
 * ```
 *
 * @category Client and lifecycle
 */
export function defineBot<
    const F extends MessageFields | undefined = undefined,
    const Events = unknown,
    const S extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
    const C extends BotCommandEntries<S> = BotCommandEntries<S>,
    RouterServices = never,
    OptionsError = never,
    OptionsServices = never,
    SetupServices = never,
    ReadyServices = never,
    Callbacks = unknown,
    const G extends Readonly<Record<string, unknown>> = {},
    TeardownServices = never,
    ShardingIdentifyServices = never,
    ShardingLoadServices = never,
    ShardingSaveServices = never,
    SetupState = void,
    LayerOut = never,
    LayerError = never,
    LayerIn = never,
    Token extends Config.Config<Redacted.Redacted<string> | string | undefined> | undefined = undefined,
>(
    options: Omit<
        BotOptions<
            unknown,
            unknown,
            OptionsError,
            OptionsServices,
            F,
            ShardingIdentifyServices,
            ShardingLoadServices,
            ShardingSaveServices
        >,
        "token" | "events" | "commands" | "setup" | "teardown"
    > & {
        /** Optional declarative Config token resolved when runBot runs and substituted with a fixture token in tests */
        readonly token?: Token
        /** Optional Effect Layer built when runBot or createTestBot runs to provide services to setup, events, commands and teardown */
        readonly layer?: Layer.Layer<LayerOut, LayerError, LayerIn>
        /** Event handlers, as in runBot */
        readonly events?: BotEvents<unknown, unknown, SelectedMessage<F>, NoInfer<SetupState>>
        /** Prefix commands, as in runBot */
        readonly commands?: BotCommandsOptions<
            SelectedMessage<F>,
            S,
            C,
            [NoInfer<RouterServices>] extends [never] ? unknown : NoInfer<RouterServices>,
            [NoInfer<ReadyServices>] extends [never] ? unknown : NoInfer<ReadyServices>,
            unknown,
            G,
            NoInfer<SetupState>
        >
        /** Startup work before the gateway connects, as in runBot. A non-undefined produced value becomes `state` in event handlers, commands and teardown */
        readonly setup?: (client: Client<SelectedMessage<F>>) => Effect.Effect<SetupState, unknown, SetupServices>
        /** Cleanup work run after client.shutdown finishes, as in runBot */
        readonly teardown?: (
            client: Client<SelectedMessage<F>>,
            state?: [NoInfer<SetupState>] extends [void] ? undefined : NoInfer<SetupState>,
        ) => Effect.Effect<unknown, unknown, TeardownServices>
    } & {
        /**
         * The same event handlers, read on their own so that a union-typed option keeps every member's handler services.
         * Inferred from this separate member, because without exactOptionalPropertyTypes the optional property adds
         * undefined, and inference into an intersection inside that union kept only the first member
         */
        readonly events?: Events
        /**
         * The same prefix commands, read on their own so that a union-typed option keeps every member's callback services.
         * Inferred from this separate member, because without exactOptionalPropertyTypes the optional property adds
         * undefined, and inference into an intersection inside that union kept only the first member
         */
        readonly commands?: Callbacks
    } & ([unknown extends Events ? never : Events extends unknown ? Exclude<keyof Events, EventName> : never] extends [
            never,
        ]
            ? {}
            : {
                  /** Disallows keys outside EventName on any member of an inline or union-typed events object */
                  readonly events?: Record<
                      unknown extends Events
                          ? never
                          : Events extends unknown
                            ? Exclude<keyof Events, EventName>
                            : never,
                      never
                  >
              }) &
        ([
            unknown extends Callbacks
                ? never
                : Callbacks extends unknown
                  ? Exclude<keyof Callbacks, keyof BotCommandsOptions>
                  : never,
        ] extends [never]
            ? {}
            : {
                  /** Disallows keys outside BotCommandsOptions on any member of an inline or union-typed commands object */
                  readonly commands?: Record<
                      unknown extends Callbacks
                          ? never
                          : Callbacks extends unknown
                            ? Exclude<keyof Callbacks, keyof BotCommandsOptions>
                            : never,
                      never
                  >
              }) &
        ([
            unknown extends Callbacks
                ? never
                : Callbacks extends unknown
                  ? Callbacks[keyof Callbacks & "commands"] extends infer Batch
                      ? Batch extends unknown
                          ? unknown extends Batch
                              ? never
                              : Batch extends (...args: never[]) => unknown
                                ? never
                                : Batch[keyof Batch] extends infer Entry
                                  ? Entry extends unknown
                                      ? unknown extends Entry
                                          ? never
                                          : Exclude<
                                                keyof Entry,
                                                keyof Omit<
                                                    PrefixCommand<unknown, unknown, CommandArgumentSchema, MessageCore>,
                                                    "name"
                                                >
                                            >
                                      : never
                                  : never
                          : never
                      : never
                  : never,
        ] extends [never]
            ? {}
            : {
                  /** Disallows "name" and unknown command keys on any member of an inline or union-typed commands batch */
                  readonly commands?: {
                      /** Batch entries checked against PrefixCommand keys excluding "name" */
                      readonly commands?: {
                          readonly [
                              K in unknown extends Callbacks
                                  ? never
                                  : Callbacks extends unknown
                                    ? Callbacks[keyof Callbacks & "commands"] extends infer Batch
                                        ? Batch extends unknown
                                            ? unknown extends Batch
                                                ? never
                                                : Batch extends (...args: never[]) => unknown
                                                  ? never
                                                  : keyof Batch
                                            : never
                                        : never
                                    : never
                          ]?: Record<
                              unknown extends Callbacks
                                  ? never
                                  : Callbacks extends unknown
                                    ? Callbacks[keyof Callbacks & "commands"] extends infer Batch
                                        ? Batch extends unknown
                                            ? unknown extends Batch
                                                ? never
                                                : Batch extends (...args: never[]) => unknown
                                                  ? never
                                                  : Batch[K & keyof Batch] extends infer Entry
                                                    ? Entry extends unknown
                                                        ? unknown extends Entry
                                                            ? never
                                                            : Exclude<
                                                                  keyof Entry,
                                                                  keyof Omit<
                                                                      PrefixCommand<
                                                                          unknown,
                                                                          unknown,
                                                                          CommandArgumentSchema,
                                                                          MessageCore
                                                                      >,
                                                                      "name"
                                                                  >
                                                              >
                                                        : never
                                                    : never
                                            : never
                                        : never
                                    : never,
                              never
                          >
                      }
                  }
              }),
    // Events and commands keep their own inferred types rather than intersections, so runBot and createTestBot infer
    // the same event handlers, commands and callback services from defined options as from inline ones
): Omit<
    typeof options,
    | (unknown extends Events ? never : "events")
    | (unknown extends Callbacks ? never : "commands")
    | ([Token] extends [undefined] ? "token" : never)
    | ([LayerOut | LayerError | LayerIn] extends [never] ? "layer" : never)
> &
    (unknown extends Events
        ? {}
        : {
              /** The event handlers passed in, with their own inferred type, as in runBot */
              readonly events?: Events
          }) &
    (unknown extends Callbacks
        ? {}
        : {
              /** The prefix commands passed in, with their own inferred type, as in runBot */
              readonly commands?: Callbacks
          }) &
    ([Token] extends [undefined]
        ? {}
        : {
              /** The declarative Config token passed in */
              readonly token: Token
          }) &
    ([LayerOut | LayerError | LayerIn] extends [never]
        ? {}
        : {
              /** The Effect Layer passed in */
              readonly layer: Layer.Layer<LayerOut, LayerError, LayerIn>
          }) {
    return options as never
}

/**
 * Run a bot from one configuration object in the application's Effect context and scope.
 * When the Effect runs, it creates the client and registers every event handler and command before the gateway
 * starts, so no event is missed and no handler runs before registration and setup complete.
 * A malformed option, misspelled option key, non-function handler, unsupported event name, invalid delivery setting or
 * invalid command is misuse and dies with ConfigurationError. Every option is checked before any client, signal
 * listener or request exists, even when the signal is already aborted, so misuse leaves nothing to clean up.
 * A missing or empty token, usually from an unset environment variable, is a failure instead: Once every other option
 * is valid, the bot fails with ConfigurationError with field token before any client exists.
 * Handler and command failures are reported to onError, or logged with their full Cause, and do not stop the bot.
 * By default, messageCreate and messageUpdate events written by bots skip the events handlers and prefix commands.
 * Set ignoreBots to false to opt out.
 * A failed setup Effect or a throwing commands register callback fails the bot with ApplicationError before it connects.
 * A subscription that closes while the bot runs fails the bot with CriticalWorkerStoppedError. That includes a handler
 * or command router set to overflow "stop" whose queue overflows. The overflow is still reported to onError or logged,
 * and the error names the event and the exceeded capacity, with the EventOverflowError as its cause. Cleanup is awaited.
 * Aborting the signal option, or SIGINT or SIGTERM when processSignals is true, stops the bot successfully after running
 * handlers, scheduled tasks and their requests have had up to drainMs, default 5,000 ms, to finish.
 * Fiber interruption remains interruption and does not drain.
 * Process signals stay opt-in here, because a launcher such as NodeRuntime.runMain already interrupts the program on
 * SIGINT and SIGTERM. Set processSignals to true only when nothing else handles them and a drained stop is wanted.
 * By default a failure or defect that stops the bot, including misuse and a missing token, is also logged once, with
 * code lifecycle.botFailed unless the client already logged that error, and sets process.exitCode to 1, so running the
 * Effect needs no further handling.
 * Set reportFailure to false when the application handles the failure and exit status itself.
 * Reports before client creation use the configured logging settings, print no stack for a missing token and mask the
 * token after removing surrounding whitespace and one pair of matching quotes. An option getter that throws remains
 * the original defect. For that report, token, logging and reportFailure are read independently and may be read again
 * if the option snapshot already read them.
 * A throwing reporting getter does not discard the other readable settings. Unusable logging uses the native default
 * output, and an unreadable reportFailure setting keeps reporting enabled.
 * No separate runtime is created and the process is not exited
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import { runBot } from "@neontechspace/fluxerly/effect"
 *
 * export function pingBot(token: string | undefined) {
 *     return runBot({
 *         token,
 *         processSignals: true,
 *         commands: {
 *             prefix: "!",
 *             commands: {
 *                 ping: { execute: ({ reply }) => reply("Pong!") },
 *             },
 *         },
 *         events: {
 *             guildCreate: ({ event }) => Effect.logInfo(`Joined ${event.name}`),
 *         },
 *     })
 * }
 * ```
 *
 * @category Client and lifecycle
 */
export function runBot<
    const F extends MessageFields | undefined = undefined,
    const Events = unknown,
    const S extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
    const C extends BotCommandEntries<S> = BotCommandEntries<S>,
    RouterServices = never,
    OptionsError = never,
    OptionsServices = never,
    SetupServices = never,
    ReadyServices = never,
    Callbacks = unknown,
    const G extends Readonly<Record<string, unknown>> = {},
    TeardownServices = never,
    ShardingIdentifyServices = never,
    ShardingLoadServices = never,
    ShardingSaveServices = never,
    SetupState = void,
    Token extends
        string | Redacted.Redacted<string> | Config.Config<Redacted.Redacted<string> | string | undefined> | undefined =
        string | Redacted.Redacted<string> | undefined,
    LayerOut = never,
    LayerError = never,
    LayerIn = never,
>(
    options: Omit<
        BotOptions<
            unknown,
            unknown,
            OptionsError,
            OptionsServices,
            F,
            ShardingIdentifyServices,
            ShardingLoadServices,
            ShardingSaveServices
        >,
        "token" | "events" | "commands" | "setup" | "teardown"
    > & {
        /** Bot token as a plain string, an Effect Redacted string or an Effect Config such as `Config.Redacted("FLUXER_BOT_TOKEN")`. When a Config is passed, it is read when the runBot Effect runs and adds ConfigError to the failure channel */
        readonly token?: Token
        /** Optional Effect Layer built for the duration of the bot run and merged into the Effect context before resolving Config tokens, creating the client, running setup, handlers, commands and teardown */
        readonly layer?: Layer.Layer<LayerOut, LayerError, LayerIn>
        /** Event handlers, as in BotOptions */
        readonly events?: BotEvents<unknown, unknown, SelectedMessage<F>, NoInfer<SetupState>>
        /** Prefix commands, as in BotOptions */
        readonly commands?: BotCommandsOptions<
            SelectedMessage<F>,
            S,
            C,
            [NoInfer<RouterServices>] extends [never] ? unknown : NoInfer<RouterServices>,
            [NoInfer<ReadyServices>] extends [never] ? unknown : NoInfer<ReadyServices>,
            unknown,
            G,
            NoInfer<SetupState>
        >
        /** Startup work before the gateway connects, as in BotOptions. A non-undefined produced value becomes `state` in event handlers, commands and teardown */
        readonly setup?: (client: Client<SelectedMessage<F>>) => Effect.Effect<SetupState, unknown, SetupServices>
        /** Cleanup work run after client.shutdown finishes, as in BotOptions */
        readonly teardown?: (
            client: Client<SelectedMessage<F>>,
            state?: [NoInfer<SetupState>] extends [void] ? undefined : NoInfer<SetupState>,
        ) => Effect.Effect<unknown, unknown, TeardownServices>
    } & {
        /**
         * The same event handlers, read on their own so that a union-typed option keeps every member's handler services.
         * Inferred from this separate member, because without exactOptionalPropertyTypes the optional property adds
         * undefined, and inference into an intersection inside that union kept only the first member
         */
        readonly events?: Events
        /**
         * The same prefix commands, read on their own so that a union-typed option keeps every member's callback services.
         * Inferred from this separate member, because without exactOptionalPropertyTypes the optional property adds
         * undefined, and inference into an intersection inside that union kept only the first member
         */
        readonly commands?: Callbacks
    } & ([unknown extends Events ? never : Events extends unknown ? Exclude<keyof Events, EventName> : never] extends [
            never,
        ]
            ? {}
            : {
                  /** Disallows keys outside EventName on any member of an inline or union-typed events object */
                  readonly events?: Record<
                      unknown extends Events
                          ? never
                          : Events extends unknown
                            ? Exclude<keyof Events, EventName>
                            : never,
                      never
                  >
              }) &
        ([
            unknown extends Callbacks
                ? never
                : Callbacks extends unknown
                  ? Exclude<keyof Callbacks, keyof BotCommandsOptions>
                  : never,
        ] extends [never]
            ? {}
            : {
                  /** Disallows keys outside BotCommandsOptions on any member of an inline or union-typed commands object */
                  readonly commands?: Record<
                      unknown extends Callbacks
                          ? never
                          : Callbacks extends unknown
                            ? Exclude<keyof Callbacks, keyof BotCommandsOptions>
                            : never,
                      never
                  >
              }) &
        ([
            unknown extends Callbacks
                ? never
                : Callbacks extends unknown
                  ? Callbacks[keyof Callbacks & "commands"] extends infer Batch
                      ? Batch extends unknown
                          ? unknown extends Batch
                              ? never
                              : Batch extends (...args: never[]) => unknown
                                ? never
                                : Batch[keyof Batch] extends infer Entry
                                  ? Entry extends unknown
                                      ? unknown extends Entry
                                          ? never
                                          : Exclude<
                                                keyof Entry,
                                                keyof Omit<
                                                    PrefixCommand<unknown, unknown, CommandArgumentSchema, MessageCore>,
                                                    "name"
                                                >
                                            >
                                      : never
                                  : never
                          : never
                      : never
                  : never,
        ] extends [never]
            ? {}
            : {
                  /** Disallows "name" and unknown command keys on any member of an inline or union-typed commands batch */
                  readonly commands?: {
                      /** Batch entries checked against PrefixCommand keys excluding "name" */
                      readonly commands?: {
                          readonly [
                              K in unknown extends Callbacks
                                  ? never
                                  : Callbacks extends unknown
                                    ? Callbacks[keyof Callbacks & "commands"] extends infer Batch
                                        ? Batch extends unknown
                                            ? unknown extends Batch
                                                ? never
                                                : Batch extends (...args: never[]) => unknown
                                                  ? never
                                                  : keyof Batch
                                            : never
                                        : never
                                    : never
                          ]?: Record<
                              unknown extends Callbacks
                                  ? never
                                  : Callbacks extends unknown
                                    ? Callbacks[keyof Callbacks & "commands"] extends infer Batch
                                        ? Batch extends unknown
                                            ? unknown extends Batch
                                                ? never
                                                : Batch extends (...args: never[]) => unknown
                                                  ? never
                                                  : Batch[K & keyof Batch] extends infer Entry
                                                    ? Entry extends unknown
                                                        ? unknown extends Entry
                                                            ? never
                                                            : Exclude<
                                                                  keyof Entry,
                                                                  keyof Omit<
                                                                      PrefixCommand<
                                                                          unknown,
                                                                          unknown,
                                                                          CommandArgumentSchema,
                                                                          MessageCore
                                                                      >,
                                                                      "name"
                                                                  >
                                                              >
                                                        : never
                                                    : never
                                            : never
                                        : never
                                    : never,
                              never
                          >
                      }
                  }
              }),
): Effect.Effect<
    void,
    | ConnectError
    | CriticalWorkerStoppedError
    | ApplicationError
    | ConfigurationError
    | ([Extract<Token, Config.Config<unknown>>] extends [never] ? never : Config.ConfigError)
    | LayerError,
    | Exclude<
          | BotEventServices<Events>
          | BatchRequirements<C>
          | RouterServices
          | OptionsServices
          | ShardingIdentifyServices
          | ShardingLoadServices
          | ShardingSaveServices
          | SetupServices
          | ReadyServices
          | BotCommandCallbackServices<Callbacks>
          | TeardownServices,
          Scope.Scope | LayerOut
      >
    | LayerIn
> {
    const botOptions = options as unknown as BotOptions<unknown, unknown, unknown, unknown> & {
        readonly layer?: unknown
    }
    return Effect.suspend(() => {
        if (typeof botOptions !== "object" || botOptions === null || Array.isArray(botOptions))
            return misuse(
                new ConfigurationError("configuration", "The runBot options must be an object"),
                {},
                undefined,
            )
        let read: ReturnType<typeof readNativeBotOptions>
        try {
            read = readNativeBotOptions(botOptions)
        } catch (error) {
            const { clientOptions, reportFailure } = readNativeBotReportingOptions(botOptions)
            return misuse(error, clientOptions, reportFailure)
        }
        const {
            events,
            ignoreBots,
            commands,
            setup,
            teardown,
            signal,
            processSignals,
            reportFailure,
            drainMs,
            layer,
            clientOptions,
        } = read
        const stateRef: SetupStateRef = { ready: false, value: undefined }
        const rawToken: unknown = clientOptions.token
        const tokenConfig = Config.isConfig(rawToken) ? rawToken : undefined
        let prepared: PreparedNativeBot
        let missingToken: ConfigurationError | undefined
        try {
            if (layer !== undefined && !Layer.isLayer(layer))
                throw new ConfigurationError("configuration", 'The option "layer" must be an Effect Layer')
            validateRunOptions({ signal, processSignals, reportFailure, drainMs, teardown })
            prepared = prepareNativeBot({ events, ignoreBots, commands, setup }, stateRef)
            // Checked before the runner adds signal listeners or creates the client, so misuse has no side effects
            missingToken = validateBotClientOptions(
                tokenConfig !== undefined ? { ...clientOptions, token: "stand-in" } : clientOptions,
                true,
            )
        } catch (error) {
            return misuse(error, clientOptions, reportFailure)
        }
        const runOptions: RunBotOptions = {
            ...(signal === undefined ? {} : { signal }),
            ...(processSignals === undefined ? {} : { processSignals }),
            ...(reportFailure === undefined ? {} : { reportFailure }),
            ...(drainMs === undefined ? {} : { drainMs }),
        }
        const startCore = (resolvedClientOptions: Readonly<Record<string, unknown>>) =>
            runBotCore(
                Effect.suspend(() => createClient(resolvedClientOptions as ClientOptions)),
                (client) =>
                    Effect.gen(function* () {
                        const subscriptions = yield* registerNativeBot(client, prepared, stateRef)
                        yield* nativeBotSetup(client, prepared.setup, stateRef)
                        // A subscription stopped by overflow "stop" stops the bot, naming its event and capacity
                        return subscriptions.map((subscription, index) => ({
                            waitForClose: () =>
                                subscription.waitForClose().pipe(
                                    mapFailureCause(
                                        failures(EventOverflowError),
                                        (error) =>
                                            new CriticalWorkerStoppedError(index, {
                                                // The command router follows the event handlers and receives messageCreate
                                                event: prepared.entries[index]?.event ?? "messageCreate",
                                                error,
                                            }),
                                    ),
                                ),
                        }))
                    }),
                runOptions,
                () => standaloneBotLogger(resolvedClientOptions, true),
                teardown === undefined
                    ? undefined
                    : (client) =>
                          nativeBotTeardown(
                              client,
                              teardown as (client: Client, state?: unknown) => Effect.Effect<unknown, unknown, unknown>,
                              stateRef,
                          ),
            )
        const withOptionalLayer = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, unknown, unknown> => {
            if (layer === undefined) return effect
            return Effect.scoped(
                Effect.gen(function* () {
                    const outer = yield* Effect.context<never>()
                    const provided = yield* Layer.build(layer as Layer.Layer<unknown, unknown, unknown>).pipe(
                        Effect.onExit((exit) =>
                            Exit.isFailure(exit)
                                ? reportBotFailure(exit, standaloneBotLogger(clientOptions, true), runOptions)
                                : Effect.void,
                        ),
                    )
                    return yield* Effect.provideContext(effect, Context.merge(outer, provided))
                }),
            )
        }
        // A missing token and the callback's failure are returned even when the signal is already aborted
        const earlyFailure =
            tokenConfig === undefined ? (missingToken ?? prepared.commandsFailure) : prepared.commandsFailure
        if (earlyFailure !== undefined)
            return reportBotFailure(Exit.fail(earlyFailure), standaloneBotLogger(clientOptions, true), runOptions).pipe(
                Effect.andThen(Effect.fail(earlyFailure)),
            )
        let preAborted: boolean
        try {
            preAborted = Boolean(signal?.aborted)
        } catch (error) {
            return misuse(error, clientOptions, reportFailure)
        }
        if (preAborted) return Effect.void
        if (tokenConfig !== undefined) {
            return withOptionalLayer(
                Effect.gen(function* () {
                    const tokenExit = yield* Effect.exit(tokenConfig)
                    if (Exit.isFailure(tokenExit)) {
                        yield* reportBotFailure(tokenExit, standaloneBotLogger(clientOptions, true), runOptions)
                        return yield* Effect.failCause(tokenExit.cause)
                    }
                    const resolvedClientOptions = { ...clientOptions, token: tokenExit.value }
                    let resolvedMissingToken: ConfigurationError | undefined
                    try {
                        resolvedMissingToken = validateBotClientOptions(resolvedClientOptions, true)
                    } catch (error) {
                        return yield* misuse(error, resolvedClientOptions, reportFailure)
                    }
                    if (resolvedMissingToken !== undefined) {
                        yield* reportBotFailure(
                            Exit.fail(resolvedMissingToken),
                            standaloneBotLogger(resolvedClientOptions, true),
                            runOptions,
                        )
                        return yield* Effect.fail(resolvedMissingToken)
                    }
                    return yield* startCore(resolvedClientOptions)
                }),
            )
        }
        return withOptionalLayer(startCore(clientOptions))
    }) as never
}
