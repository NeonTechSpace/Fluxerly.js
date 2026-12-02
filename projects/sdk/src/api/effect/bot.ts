import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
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
import type { CommandArgumentSchema } from "#sdk/command-arguments"
import {
    nativeBotRouter,
    type BatchRequirements,
    type PrefixCommand,
    type PrefixCommandBatch,
    type PrefixCommandRouter,
    type PrefixCommandsOptions,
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
export type BotEventContext<K extends EventName, M extends MessageCore = Message> = {
    /** The payload delivered by the named gateway event */
    readonly event: EventMap<M>[K]
    /** The client owned by this bot run. Do not retain it after the run stops */
    readonly client: Client<M>
    /** How the client received this event, the EventContext a client.on handler receives. Its sessionEpoch tells which
     * shard session the event belongs to, its receipt orders events by arrival, and its previous holds the enabled
     * cache's snapshot from before a change or removal
     */
    readonly context: EventContext<K, M>
} & (K extends "messageCreate"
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
export type BotEventHandler<K extends EventName, E = never, R = never, M extends MessageCore = Message> = (
    context: BotEventContext<K, M>,
) => Effect.Effect<unknown, E, R>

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
> extends HandlerOptions<EventMap<M>[K]> {
    /** Called for each event */
    readonly handler: BotEventHandler<K, E, R, M>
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
export type BotEvents<E = never, R = never, M extends MessageCore = Message> = {
    readonly [K in EventName]?: BotEventHandler<K, E, R, M> | BotEventOptions<K, E, R, M> | undefined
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
                    ? Returned extends PrefixCommandRouter<infer R, never>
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
>
    extends PrefixCommandsOptions<unknown, CallbackServices, M>, HandlerOptions<M> {
    /**
     * Commands keyed by name, such as `{ ping: { execute: ({ reply }) => reply("Pong") } }`, or a callback that
     * receives the empty router and returns it with registrations, for groups or commands built elsewhere.
     * The callback runs synchronously when the runBot Effect runs. Invalid registrations and a return value other than
     * the registered router are misuse and die with ConfigurationError. Any other throw from the callback creates no
     * client, and runBot fails with ApplicationError whose source is "runBot commands" and whose cause is the thrown value
     */
    readonly commands:
        | (C &
              PrefixCommandBatch<M, S, G> & {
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
        | ((router: PrefixCommandRouter<never, M>) => PrefixCommandRouter<RouterServices, M>)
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
 * The token accepts an unvalidated environment value. A missing or blank value is not misuse: Once the other options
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
        readonly events?: BotEvents<EventError, EventServices, SelectedMessage<F>>
        /**
         * Skip messageCreate and messageUpdate events whose author is a bot, including this bot's own messages, before they
         * reach the events handlers or prefix commands. Defaults to true, so a reply cannot trigger its own handler.
         * Set false for a bridge or logging bot that handles every message, and check message.author.isBot where needed.
         * Prefix commands follow the same setting unless commands.ignoreBots sets its own.
         * A value other than a boolean is misuse and dies with ConfigurationError
         */
        readonly ignoreBots?: boolean
        /** Prefix commands registered and attached before the gateway starts. See BotCommandsOptions */
        readonly commands?: BotCommandsOptions<SelectedMessage<F>>
        /**
         * Startup work after events and commands are registered and before the gateway connects, such as extra
         * subscriptions in the bot's Scope. The bot connects only after the Effect succeeds, so no handler runs before
         * setup finishes. A failure stops the bot before connecting, and runBot fails with ApplicationError whose source is
         * "runBot setup" and whose cause is the original failure, such as the GuildOperationError of a failed read.
         * A defect or interruption stops the bot with that cause unchanged. Passed inline to runBot, the Effect's other
         * services are added to the bot's requirements.
         * The Effect runs in the bot's Scope, so its finalizers run and fibers it forks into that Scope are interrupted when
         * the bot stops, after its client has shut down. A forked fiber's failure is not reported, so start delayed,
         * repeating and background work with client.schedule instead: A requested stop lets its running work finish
         * within drainMs, and a failure reaches onError or the log. The default API instead passes setup an AbortSignal
         * that aborts when the bot begins stopping
         */
        readonly setup?: (client: Client<SelectedMessage<F>>) => Effect.Effect<unknown, unknown, Scope.Scope>
        /**
         * Cleanup work run once after `client.shutdown({ drainMs })` finishes whenever a client was created, even if setup or
         * client.run failed, was interrupted or stopped on a signal.
         * Use it to close databases, flush metrics or release external handles after every handler has finished or stopped.
         * The Effect runs in its own Scope, which closes before runBot exits, so its finalizers run during teardown.
         * A failure becomes ApplicationError with source `"runBot teardown"`, without hiding an earlier fatal failure or
         * defect. A defect remains a defect. Passed inline to runBot, the Effect's other services are added to the bot's requirements
         */
        readonly teardown?: (client: Client<SelectedMessage<F>>) => Effect.Effect<unknown, unknown, Scope.Scope>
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
function prepareNativeBot(events: unknown, ignoreBots: unknown, commands: unknown, setup: unknown): PreparedNativeBot {
    if (setup !== undefined && typeof setup !== "function")
        throw new ConfigurationError("configuration", 'The option "setup" must be a function')
    const entries = snapshotBotEvents(events)
    const skipBots = readIgnoreBots(ignoreBots)
    let router: PrefixCommandRouter<unknown, Message> | undefined
    let commandsFailure: ApplicationError | undefined
    try {
        router = commands === undefined ? undefined : nativeBotRouter<Message>(commands as never, skipBots)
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
                                  Object.freeze(
                                      event === "messageCreate"
                                          ? {
                                                event: payload,
                                                client,
                                                context,
                                                message: payload,
                                                reply: (
                                                    input: ReplyInput | MessageBuilder<true> | string,
                                                    options?: RequestOptions,
                                                ) => client.messages.reply(payload as Message, input, options),
                                            }
                                          : { event: payload, client, context },
                                  ) as BotEventContext<EventName>,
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
): Effect.Effect<void, ApplicationError, Scope.Scope> {
    if (setup === undefined) return Effect.void
    return Effect.suspend(() => setup(client)).pipe(
        // A setup failure, such as a failed read, is an application outcome. Defects stay defects, and the failure
        // channel holds application values, so failures Effect turned into defects also stay as raised
        mapFailureCause(keepConvertedFailures, (error) => new ApplicationError("runBot setup", error)),
        Effect.asVoid,
    ) as Effect.Effect<void, ApplicationError, Scope.Scope>
}

/** Run a native bot's teardown once after client.shutdown finishes. A failure becomes ApplicationError with source "runBot teardown", and defects stay defects */
function nativeBotTeardown(
    client: Client,
    teardown: ((client: Client) => Effect.Effect<unknown, unknown, unknown>) | undefined,
): Effect.Effect<void, ApplicationError, Scope.Scope> {
    if (teardown === undefined) return Effect.void
    return Effect.suspend(() => {
        const result: unknown = teardown(client)
        return Effect.isEffect(result)
            ? result
            : Effect.die(new ConfigurationError("teardown", 'The option "teardown" must return an Effect'))
    }).pipe(
        mapFailureCause(keepConvertedFailures, (error) => new ApplicationError("runBot teardown", error)),
        Effect.asVoid,
    ) as Effect.Effect<void, ApplicationError, Scope.Scope>
}

/** Split runBot options once into runner settings and client settings. A throwing getter throws its value */
function readNativeBotOptions(options: BotOptions<unknown, unknown, unknown, unknown>) {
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
        let prepared: PreparedNativeBot
        try {
            prepared = prepareNativeBot(options.events, options.ignoreBots, options.commands, options.setup)
        } catch (error) {
            return Effect.die(error)
        }
        if (prepared.commandsFailure !== undefined) return Effect.fail(prepared.commandsFailure)
        return registerNativeBot(client, prepared).pipe(Effect.as(nativeBotSetup(client, prepared.setup)))
    })
}

/**
 * Define a bot's runBot options without its token, so a module can export them for both runBot and createTestBot from
 * the Effect testing entry point.
 * Returns the same object unchanged, without copying, reading or validating it. The runBot and createTestBot functions check the
 * options when their Effects run, as they do for an inline object.
 * The function exists for type inference: Command arguments keep their declared types, such as a text argument's value
 * as a string, and handlers, router callbacks and prefix resolvers keep their own error and service types, which runBot
 * and createTestBot add to their requirements. An object annotated with BotOptions loses both. TypeScript rejects a token here, so the program passes
 * it to runBot, usually from an environment variable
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
        /** Event handlers, as in runBot */
        readonly events?: BotEvents<unknown, unknown, SelectedMessage<F>>
        /** Prefix commands, as in runBot */
        readonly commands?: BotCommandsOptions<
            SelectedMessage<F>,
            S,
            C,
            [NoInfer<RouterServices>] extends [never] ? unknown : NoInfer<RouterServices>,
            [NoInfer<ReadyServices>] extends [never] ? unknown : NoInfer<ReadyServices>,
            unknown,
            G
        >
        /** Startup work before the gateway connects, as in runBot */
        readonly setup?: (client: Client<SelectedMessage<F>>) => Effect.Effect<unknown, unknown, SetupServices>
        /** Cleanup work run after client.shutdown finishes, as in runBot */
        readonly teardown?: (client: Client<SelectedMessage<F>>) => Effect.Effect<unknown, unknown, TeardownServices>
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
    (unknown extends Events ? never : "events") | (unknown extends Callbacks ? never : "commands")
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
        "events" | "commands" | "setup" | "teardown"
    > & {
        /** Event handlers, as in BotOptions */
        readonly events?: BotEvents<unknown, unknown, SelectedMessage<F>>
        /** Prefix commands, as in BotOptions */
        readonly commands?: BotCommandsOptions<
            SelectedMessage<F>,
            S,
            C,
            [NoInfer<RouterServices>] extends [never] ? unknown : NoInfer<RouterServices>,
            [NoInfer<ReadyServices>] extends [never] ? unknown : NoInfer<ReadyServices>,
            unknown,
            G
        >
        /** Startup work before the gateway connects, as in BotOptions */
        readonly setup?: (client: Client<SelectedMessage<F>>) => Effect.Effect<unknown, unknown, SetupServices>
        /** Cleanup work run after client.shutdown finishes, as in BotOptions */
        readonly teardown?: (client: Client<SelectedMessage<F>>) => Effect.Effect<unknown, unknown, TeardownServices>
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
    ConnectError | CriticalWorkerStoppedError | ApplicationError | ConfigurationError,
    Exclude<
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
        Scope.Scope
    >
> {
    const botOptions = options as unknown as BotOptions<unknown, unknown, unknown, unknown>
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
            clientOptions,
        } = read
        let prepared: PreparedNativeBot
        let missingToken: ConfigurationError | undefined
        try {
            validateRunOptions({ signal, processSignals, reportFailure, drainMs, teardown })
            prepared = prepareNativeBot(events, ignoreBots, commands, setup)
            // Checked before the runner adds signal listeners or creates the client, so misuse has no side effects
            missingToken = validateBotClientOptions(clientOptions, true)
        } catch (error) {
            return misuse(error, clientOptions, reportFailure)
        }
        const runOptions: RunBotOptions = {
            ...(signal === undefined ? {} : { signal }),
            ...(processSignals === undefined ? {} : { processSignals }),
            ...(reportFailure === undefined ? {} : { reportFailure }),
            ...(drainMs === undefined ? {} : { drainMs }),
        }
        // A missing token and the callback's failure are returned even when the signal is already aborted
        const failure = missingToken ?? prepared.commandsFailure
        if (failure !== undefined)
            return reportBotFailure(Exit.fail(failure), standaloneBotLogger(clientOptions, true), runOptions).pipe(
                Effect.andThen(Effect.fail(failure)),
            )
        // Bound first, so the result type below does not narrow the inferred worker failure
        const run = runBotCore(
            Effect.suspend(() => createClient(clientOptions as ClientOptions)),
            (client) =>
                Effect.gen(function* () {
                    const subscriptions = yield* registerNativeBot(client, prepared)
                    yield* nativeBotSetup(client, prepared.setup)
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
            () => standaloneBotLogger(clientOptions, true),
            teardown === undefined
                ? undefined
                : (client) =>
                      nativeBotTeardown(
                          client,
                          teardown as (client: Client) => Effect.Effect<unknown, unknown, unknown>,
                      ),
        )
        return run
    }) as never
}
