// Compile-only check, run by the test typecheck: The services of router-level command callbacks reach the requirements
// of a standalone router and of runBot, defineBot and createTestBot, even when callbacks need different services, fail
// with different errors or the options are an annotated union whose members have different callbacks. tests/types/tsconfig.starter.json compiles it
// again without exactOptionalPropertyTypes, as projects created by the starter do
import { Context, Data, Effect, type Scope } from "effect"
import {
    commands,
    defineBot,
    guards,
    runBot,
    type BotCommandEntries,
    type BotEvents,
    type BotEventServices,
    type CommandRequirements,
    type CooldownStore,
    type MemberReference,
    type Message,
    type MessageCore,
    type PrefixCommandGuard,
    type PrefixCommandRejectionFeedback,
    type PrefixCommandRouter,
    type SelectedMessage,
} from "../../src/effect.js"
import { createTestBot } from "../../src/effect-testing.js"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Assert<T extends true> = T
type Requirements<T> = T extends Effect.Effect<unknown, unknown, infer R> ? Exclude<R, Scope.Scope> : never
type RouterServices<T> = T extends PrefixCommandRouter<infer R, MessageCore> ? R : never

class Database extends Context.Service<Database, { readonly prefix: Effect.Effect<string> }>()("Database") {}
class Metrics extends Context.Service<Metrics, { readonly count: Effect.Effect<void> }>()("Metrics") {}
class Audit extends Context.Service<Audit, { readonly note: Effect.Effect<void> }>()("Audit") {}

// A prefix resolver and onUnmatched that need different services make a router that requires both
export const mixed = commands.create({
    prefix: () => Database.use((database) => database.prefix),
    onUnmatched: () => Metrics.use((metrics) => metrics.count),
})
export const mixedRequires: Assert<Equal<RouterServices<typeof mixed>, Database | Metrics>> = true

// Every router-level callback adds its services, and registered commands add theirs on top
export const everyCallback = commands
    .create({
        prefix: "!",
        onReject: () => Database.use((database) => database.prefix),
        use: [
            (_context, next) =>
                Effect.andThen(
                    Metrics.use((metrics) => metrics.count),
                    next,
                ),
        ],
        onUnmatched: () => Effect.void,
    })
    .register({ name: "note", execute: () => Audit.use((audit) => audit.note) })
export const everyCallbackRequires: Assert<Equal<RouterServices<typeof everyCallback>, Database | Metrics | Audit>> =
    true

// Callbacks without services and a text prefix require nothing, so the router attaches without providing services
export const plain = commands.create({ prefix: "!", onReject: "reply", onUnmatched: () => Effect.void })
export const plainRequires: Assert<Equal<RouterServices<typeof plain>, never>> = true

// Explicit type arguments keep compiling and still name what the router requires
export const explicitUnion = commands.create<never, Database | Metrics>({
    prefix: () => Database.use((database) => database.prefix),
    onUnmatched: () => Metrics.use((metrics) => metrics.count),
})
export const explicitUnionRequires: Assert<Equal<RouterServices<typeof explicitUnion>, Database | Metrics>> = true
export const explicitMessage = commands.create<never, never, MessageCore>({
    prefix: (message) => (message.content.startsWith("?") ? "?" : "!"),
})
export const explicitMessageType: Assert<Equal<typeof explicitMessage, PrefixCommandRouter<never, MessageCore>>> = true
export const defaultMessageType: Assert<Equal<typeof plain, PrefixCommandRouter<never, Message>>> = true

// An explicit R limits every callback to its services, so one that needs more is rejected
export const tooNarrow = commands.create<never, Database>({
    prefix: () => Database.use((database) => database.prefix),
    // @ts-expect-error Metrics is not in the explicit services
    // @effect-diagnostics-next-line missingEffectContext:off
    onUnmatched: () => Metrics.use((metrics) => metrics.count),
})

// A misspelled option is still rejected
// @ts-expect-error onUnmatchd is not an option of commands.create
export const misspelled = commands.create({ prefix: "!", onUnmatchd: () => Effect.void })

// An annotated union of options, where only some members have a callback, keeps every member's services
const definitions = { ping: { execute: () => Effect.void } }
type UnionOptions =
    | {
          readonly prefix: string
          readonly commands: typeof definitions
          readonly onError: () => Effect.Effect<void, never, Database>
      }
    | {
          readonly prefix: string
          readonly commands: typeof definitions
          readonly onUnmatched: () => Effect.Effect<void, never, Metrics>
      }
declare const unionOptions: UnionOptions

export const direct = runBot({ token: undefined, commands: unionOptions })
export const directRequires: Assert<Equal<Requirements<typeof direct>, Database | Metrics>> = true
export const tested = createTestBot({ commands: unionOptions })
export const testedRequires: Assert<Equal<Requirements<typeof tested>, Database | Metrics>> = true
const defined = defineBot({ commands: unionOptions })
export const definedRun = runBot({ token: undefined, ...defined })
export const definedRequires: Assert<Equal<Requirements<typeof definedRun>, Database | Metrics>> = true

// A union of command options whose members require distinct partitionReady services keeps every member's services
type UnionPartitionReadyOptions =
    | {
          readonly prefix: string
          readonly commands: typeof definitions
          readonly partition: "channel"
          readonly partitionReady: (key: string) => Effect.Effect<void, never, Database>
      }
    | {
          readonly prefix: string
          readonly commands: typeof definitions
          readonly partition: "guild"
          readonly partitionReady: (key: string) => Effect.Effect<void, never, Metrics>
      }
declare const unionReadyOptions: UnionPartitionReadyOptions

export const directReady = runBot({ token: undefined, commands: unionReadyOptions })
export const directReadyRequires: Assert<Equal<Requirements<typeof directReady>, Database | Metrics>> = true
export const testedReady = createTestBot({ commands: unionReadyOptions })
export const testedReadyRequires: Assert<Equal<Requirements<typeof testedReady>, Database | Metrics>> = true
const definedReady = defineBot({ commands: unionReadyOptions })
export const definedReadyRun = runBot({ token: undefined, ...definedReady })
export const definedReadyRunRequires: Assert<Equal<Requirements<typeof definedReadyRun>, Database | Metrics>> = true
export const definedReadyTest = createTestBot(definedReady)
export const definedReadyTestRequires: Assert<Equal<Requirements<typeof definedReadyTest>, Database | Metrics>> = true

// Inline partitionReady still contextually types key as string and adds its services
export const inlineReady = runBot({
    token: undefined,
    commands: {
        prefix: "!",
        partition: "channel",
        partitionReady: (key) => {
            const checkKey: Assert<Equal<typeof key, string>> = true
            void checkKey
            return Database.use((database) => database.prefix)
        },
        commands: definitions,
    },
})
export const inlineReadyRequires: Assert<Equal<Requirements<typeof inlineReady>, Database>> = true

// One registered command whose guard, onReject, cooldown store and execute need different services makes a router that
// requires all of them, without type arguments
class Auth extends Context.Service<Auth, { readonly allowed: Effect.Effect<boolean> }>()("Auth") {}
const auditStore = {
    claim: () => Audit.use((audit) => audit.note).pipe(Effect.as({ _tag: "CooldownAcquired" as const, retryAtMs: 0 })),
}
export const mixedCommand = commands.create({ prefix: "!" }).register({
    name: "ban",
    guard: () => Auth.use((auth) => auth.allowed),
    onReject: () => Metrics.use((metrics) => metrics.count),
    cooldown: { durationMs: 1_000, store: auditStore },
    execute: () => Database.use((database) => database.prefix),
})
export const mixedCommandRequires: Assert<
    Equal<RouterServices<typeof mixedCommand>, Auth | Database | Metrics | Audit>
> = true

// Explicit type arguments keep limiting every callback of the command to the named services
export const explicitCommand = commands.create({ prefix: "!" }).register<never, Auth | Database>({
    name: "ban",
    guard: () => Auth.use((auth) => auth.allowed),
    execute: () => Database.use((database) => database.prefix),
})
export const explicitCommandRequires: Assert<Equal<RouterServices<typeof explicitCommand>, Auth | Database>> = true
export const explicitCommandTooNarrow = commands.create({ prefix: "!" }).register<never, Database>({
    name: "ban",
    // @ts-expect-error Auth is not in the explicit services
    // @effect-diagnostics-next-line missingEffectContext:off
    guard: () => Auth.use((auth) => auth.allowed),
    execute: () => Database.use((database) => database.prefix),
})

// Explicit <E, R2> without S rejects undeclared argument keys instead of silently collapsing values to {}
export const explicitCommandUndeclaredArguments = commands.create({ prefix: "!" }).register<never, Database>({
    name: "ban",
    // @ts-expect-error Passing arguments with explicit <E, R2> requires omitting type arguments or supplying S
    arguments: { count: { type: "integer" } },
    execute: () => Database.use((database) => database.prefix),
})
export const explicitCommandEmptyArguments = commands.create({ prefix: "!" }).register<never, Database>({
    name: "ban",
    arguments: {},
    execute: () => Database.use((database) => database.prefix),
})
export const explicitCommandWithSchema = commands
    .create({ prefix: "!" })
    .register<never, Database, { readonly count: { readonly type: "integer" } }>({
        name: "ban",
        arguments: { count: { type: "integer" } },
        execute: ({ values }) => {
            const count: Assert<Equal<typeof values.count, number>> = true
            void count
            return Database.use((database) => database.prefix)
        },
    })

// A guard in an optional property, such as one a factory spreads in conditionally, still adds its services
function guardedCommand(guard?: PrefixCommandGuard<never, Auth>) {
    return { execute: () => Effect.void, ...(guard === undefined ? {} : { guard }) }
}
const spreadGuard = guardedCommand(() => Auth.use((auth) => auth.allowed))
export const spreadGuardRequires: Assert<Equal<CommandRequirements<typeof spreadGuard>, Auth>> = true
export const spreadGuardBot = runBot({ token: undefined, commands: { prefix: "!", commands: { ban: spreadGuard } } })
export const spreadGuardBotRequires: Assert<Equal<Requirements<typeof spreadGuardBot>, Auth>> = true
export const spreadGuardTest = createTestBot({ commands: { prefix: "!", commands: { ban: spreadGuard } } })
export const spreadGuardTestRequires: Assert<Equal<Requirements<typeof spreadGuardTest>, Auth>> = true

// An interface that declares the callbacks as optional properties counts each one's services
interface DeclaredCommand {
    readonly guard?: PrefixCommandGuard<never, Auth>
    readonly onReject?: PrefixCommandRejectionFeedback<never, Metrics>
    readonly cooldown?: { readonly durationMs: number; readonly store?: CooldownStore<never, Audit> }
    readonly execute: () => Effect.Effect<void>
}
export const declaredRequires: Assert<Equal<CommandRequirements<DeclaredCommand>, Auth | Metrics | Audit>> = true

// Callbacks that fail with different errors compile without type arguments, in register and in commands.create
class AuthError extends Data.TaggedError("AuthError")<{}> {}
class DbError extends Data.TaggedError("DbError")<{}> {}
class ReplyError extends Data.TaggedError("ReplyError")<{}> {}
class StoreError extends Data.TaggedError("StoreError")<{}> {}
const failingStore = { claim: () => Effect.fail(new StoreError()) }
export const mixedErrors = commands.create({ prefix: "!" }).register({
    name: "note",
    guard: () => Effect.fail(new AuthError()),
    onReject: () => Effect.fail(new ReplyError()),
    cooldown: { durationMs: 1_000, store: failingStore },
    execute: () => Effect.fail(new DbError()),
})
export const mixedErrorsRequires: Assert<Equal<RouterServices<typeof mixedErrors>, never>> = true
export const mixedRouterErrors = commands.create({
    prefix: "!",
    onReject: () => Effect.fail(new ReplyError()),
    use: [(_context, next) => Effect.andThen(Effect.fail(new AuthError()), next)],
    onUnmatched: () => Effect.fail(new DbError()),
})
export const mixedRouterErrorsRequires: Assert<Equal<RouterServices<typeof mixedRouterErrors>, never>> = true

// Explicit errors keep compiling, and they limit every callback to the named errors
export const explicitErrors = commands.create({ prefix: "!" }).register<AuthError | DbError, never>({
    name: "note",
    guard: () => Effect.fail(new AuthError()),
    execute: () => Effect.fail(new DbError()),
})
export const explicitErrorsTooNarrow = commands.create({ prefix: "!" }).register<DbError, never>({
    name: "note",
    // @ts-expect-error AuthError is not in the explicit errors
    // @effect-diagnostics-next-line missingEffectError:off
    guard: () => Effect.fail(new AuthError()),
    execute: () => Effect.fail(new DbError()),
})
export const explicitRouterErrors = commands.create<ReplyError | DbError>({
    prefix: "!",
    onReject: () => Effect.fail(new ReplyError()),
    onUnmatched: () => Effect.fail(new DbError()),
})
export const explicitRouterErrorsTooNarrow = commands.create<ReplyError>({
    prefix: "!",
    onReject: () => Effect.fail(new ReplyError()),
    // @ts-expect-error DbError is not in the explicit errors
    // @effect-diagnostics-next-line missingEffectError:off
    onUnmatched: () => Effect.fail(new DbError()),
})

// BotEventServices<unknown> and BotEventServices<BotEvents<...>> evaluate cleanly to never
export const unknownEventServices: Assert<Equal<BotEventServices<unknown>, never>> = true
export const undefinedEventServices: Assert<Equal<BotEventServices<undefined>, never>> = true
export const wideEventServices: Assert<Equal<BotEventServices<BotEvents<unknown, unknown, Message>>, never>> = true

// Union-typed events with distinct keys keep every member's services across runBot, createTestBot and defineBot
type DistinctUnionEvents =
    | { readonly messageCreate: () => Effect.Effect<void, never, Database> }
    | { readonly guildCreate: () => Effect.Effect<void, never, Metrics> }
declare const distinctUnionEvents: DistinctUnionEvents

export const distinctUnionEventsRun = runBot({ token: undefined, events: distinctUnionEvents })
export const distinctUnionEventsRunRequires: Assert<
    Equal<Requirements<typeof distinctUnionEventsRun>, Database | Metrics>
> = true
export const distinctUnionEventsTest = createTestBot({ events: distinctUnionEvents })
export const distinctUnionEventsTestRequires: Assert<
    Equal<Requirements<typeof distinctUnionEventsTest>, Database | Metrics>
> = true
const distinctUnionEventsDefined = defineBot({ events: distinctUnionEvents })
export const distinctUnionEventsDefinedRun = runBot({ token: undefined, ...distinctUnionEventsDefined })
export const distinctUnionEventsDefinedRunRequires: Assert<
    Equal<Requirements<typeof distinctUnionEventsDefinedRun>, Database | Metrics>
> = true
export const distinctUnionEventsDefinedTest = createTestBot(distinctUnionEventsDefined)
export const distinctUnionEventsDefinedTestRequires: Assert<
    Equal<Requirements<typeof distinctUnionEventsDefinedTest>, Database | Metrics>
> = true

// Union-typed events sharing the same key keep every member's services across runBot, createTestBot and defineBot
type SameKeyUnionEvents =
    | { readonly messageCreate: () => Effect.Effect<void, never, Database> }
    | { readonly messageCreate: () => Effect.Effect<void, never, Metrics> }
declare const sameKeyUnionEvents: SameKeyUnionEvents

export const sameKeyUnionEventsRun = runBot({ token: undefined, events: sameKeyUnionEvents })
export const sameKeyUnionEventsRunRequires: Assert<
    Equal<Requirements<typeof sameKeyUnionEventsRun>, Database | Metrics>
> = true
export const sameKeyUnionEventsTest = createTestBot({ events: sameKeyUnionEvents })
export const sameKeyUnionEventsTestRequires: Assert<
    Equal<Requirements<typeof sameKeyUnionEventsTest>, Database | Metrics>
> = true
const sameKeyUnionEventsDefined = defineBot({ events: sameKeyUnionEvents })
export const sameKeyUnionEventsDefinedRun = runBot({ token: undefined, ...sameKeyUnionEventsDefined })
export const sameKeyUnionEventsDefinedRunRequires: Assert<
    Equal<Requirements<typeof sameKeyUnionEventsDefinedRun>, Database | Metrics>
> = true
export const sameKeyUnionEventsDefinedTest = createTestBot(sameKeyUnionEventsDefined)
export const sameKeyUnionEventsDefinedTestRequires: Assert<
    Equal<Requirements<typeof sameKeyUnionEventsDefinedTest>, Database | Metrics>
> = true

// Union-typed event option objects keep handler, onError and partitionReady services across all members
type OptionObjectUnionEvents =
    | {
          readonly messageCreate: {
              readonly partition: "channel"
              readonly handler: () => Effect.Effect<void, never, Database>
              readonly partitionReady: (key: string) => Effect.Effect<void, never, Auth>
          }
      }
    | {
          readonly guildCreate: {
              readonly handler: () => Effect.Effect<void, never, Metrics>
              readonly onError: () => Effect.Effect<void, never, Audit>
          }
      }
declare const optionObjectUnionEvents: OptionObjectUnionEvents

export const optionObjectUnionEventsRun = runBot({ token: undefined, events: optionObjectUnionEvents })
export const optionObjectUnionEventsRunRequires: Assert<
    Equal<Requirements<typeof optionObjectUnionEventsRun>, Database | Auth | Metrics | Audit>
> = true
const optionObjectUnionEventsDefined = defineBot({ events: optionObjectUnionEvents })
export const optionObjectUnionEventsDefinedTest = createTestBot(optionObjectUnionEventsDefined)
export const optionObjectUnionEventsDefinedTestRequires: Assert<
    Equal<Requirements<typeof optionObjectUnionEventsDefinedTest>, Database | Auth | Metrics | Audit>
> = true

// defineBot with both union events and union commands preserves both sets of services for runBot and createTestBot
const definedBothUnions = defineBot({ events: distinctUnionEvents, commands: unionReadyOptions })
export const definedBothUnionsRun = runBot({ token: undefined, ...definedBothUnions })
export const definedBothUnionsRunRequires: Assert<
    Equal<Requirements<typeof definedBothUnionsRun>, Database | Metrics>
> = true
export const definedBothUnionsTest = createTestBot(definedBothUnions)
export const definedBothUnionsTestRequires: Assert<
    Equal<Requirements<typeof definedBothUnionsTest>, Database | Metrics>
> = true

// Inline events keep contextual parameter typing, including selected messageFields, across defineBot, runBot and createTestBot
type EmbedsOnly = SelectedMessage<readonly ["embeds"]>
export const inlineSelectedEventsDefined = defineBot({
    messageFields: ["embeds"],
    events: {
        messageCreate: ({ message, reply }) => {
            const checkSelected: Assert<Equal<typeof message, EmbedsOnly>> = true
            void [checkSelected, reply]
            return Database.use((database) => database.prefix)
        },
    },
})
export const inlineSelectedEventsDefinedRun = runBot({ token: undefined, ...inlineSelectedEventsDefined })
export const inlineSelectedEventsDefinedRunRequires: Assert<
    Equal<Requirements<typeof inlineSelectedEventsDefinedRun>, Database>
> = true
export const inlineSelectedEventsDefinedTest = createTestBot(inlineSelectedEventsDefined)
export const inlineSelectedEventsDefinedTestRequires: Assert<
    Equal<Requirements<typeof inlineSelectedEventsDefinedTest>, Database>
> = true

// Unknown event keys are rejected both inline and on any member of a union-typed events object
type UnionWithUnknownEventKey =
    | { readonly messageCreate: () => Effect.Effect<void, never, Database> }
    | {
          readonly guildCreate: () => Effect.Effect<void, never, Metrics>
          readonly notAnEvent: () => Effect.Effect<void>
      }
declare const unionWithUnknownEventKey: UnionWithUnknownEventKey

export const inlineUnknownEventRun = runBot({
    token: undefined,
    // @ts-expect-error messageCreated is not a valid EventName
    events: { messageCreated: () => Effect.void },
})
export const inlineUnknownEventDefine = defineBot({
    // @ts-expect-error messageCreated is not a valid EventName
    events: { messageCreated: () => Effect.void },
})
export const inlineUnknownEventTest = createTestBot({
    // @ts-expect-error messageCreated is not a valid EventName
    events: { messageCreated: () => Effect.void },
})
export const unionUnknownEventRun = runBot({
    token: undefined,
    // @ts-expect-error notAnEvent on a union member is not a valid EventName
    events: unionWithUnknownEventKey,
})
export const unionUnknownEventDefine = defineBot({
    // @ts-expect-error notAnEvent on a union member is not a valid EventName
    events: unionWithUnknownEventKey,
})
export const unionUnknownEventTest = createTestBot({
    // @ts-expect-error notAnEvent on a union member is not a valid EventName
    events: unionWithUnknownEventKey,
})

// Explicit ReadyServices constrains commands.partitionReady in defineBot, runBot and createTestBot
export const explicitReadyDefineOk = defineBot<
    undefined,
    unknown,
    {},
    BotCommandEntries<{}>,
    never,
    never,
    never,
    never,
    Database
>({
    commands: {
        prefix: "!",
        partition: "channel",
        partitionReady: () => Database.use((database) => database.prefix),
        commands: {},
    },
})
export const explicitReadyDefineTooNarrow = defineBot<
    undefined,
    unknown,
    {},
    BotCommandEntries<{}>,
    never,
    never,
    never,
    never,
    Database
>({
    commands: {
        prefix: "!",
        partition: "channel",
        // @ts-expect-error Metrics is not in explicit ReadyServices
        // @effect-diagnostics-next-line missingEffectContext:off
        partitionReady: () => Metrics.use((metrics) => metrics.count),
        commands: {},
    },
})
export const explicitReadyRunOk = runBot<
    undefined,
    unknown,
    {},
    BotCommandEntries<{}>,
    never,
    never,
    never,
    never,
    Database
>({
    token: undefined,
    commands: {
        prefix: "!",
        partition: "channel",
        partitionReady: () => Database.use((database) => database.prefix),
        commands: {},
    },
})
export const explicitReadyRunRequires: Assert<Equal<Requirements<typeof explicitReadyRunOk>, Database>> = true
export const explicitReadyRunTooNarrow = runBot<
    undefined,
    unknown,
    {},
    BotCommandEntries<{}>,
    never,
    never,
    never,
    never,
    Database
>({
    token: undefined,
    commands: {
        prefix: "!",
        partition: "channel",
        // @ts-expect-error Metrics is not in explicit ReadyServices
        // @effect-diagnostics-next-line missingEffectContext:off
        partitionReady: () => Metrics.use((metrics) => metrics.count),
        commands: {},
    },
})
export const explicitReadyTestOk = createTestBot<
    undefined,
    unknown,
    {},
    BotCommandEntries<{}>,
    never,
    never,
    never,
    never,
    Database
>({
    commands: {
        prefix: "!",
        partition: "channel",
        partitionReady: () => Database.use((database) => database.prefix),
        commands: {},
    },
})
export const explicitReadyTestRequires: Assert<Equal<Requirements<typeof explicitReadyTestOk>, Database>> = true
export const explicitReadyTestTooNarrow = createTestBot<
    undefined,
    unknown,
    {},
    BotCommandEntries<{}>,
    never,
    never,
    never,
    never,
    Database
>({
    commands: {
        prefix: "!",
        partition: "channel",
        // @ts-expect-error Metrics is not in explicit ReadyServices
        // @effect-diagnostics-next-line missingEffectContext:off
        partitionReady: () => Metrics.use((metrics) => metrics.count),
        commands: {},
    },
})

// PrefixCommandRouter<out R> is covariant in R and refuses silent service erasure
declare const dbRouter: PrefixCommandRouter<Database>
declare const plainRouter: PrefixCommandRouter<never>
export const routerWidensToUnion: PrefixCommandRouter<Database | Metrics> = dbRouter
export const routerWidensToUnknown: PrefixCommandRouter<unknown> = dbRouter
export const plainRouterWidensToDb: PrefixCommandRouter<Database> = plainRouter
// @ts-expect-error A router requiring Database cannot be assigned to PrefixCommandRouter<never>
export const routerCannotEraseServices: PrefixCommandRouter<never> = dbRouter
// @ts-expect-error A router requiring Database cannot be assigned to PrefixCommandRouter (default R = never)
export const routerCannotEraseDefaultServices: PrefixCommandRouter = dbRouter
// @ts-expect-error A router requiring Database cannot be assigned to PrefixCommandRouter<Metrics>
export const routerCannotSwapServices: PrefixCommandRouter<Metrics> = dbRouter

// Union router callbacks keep every branch's services across runBot, createTestBot and defineBot
type UnionRouterOptions =
    | {
          readonly prefix: string
          readonly commands: (router: PrefixCommandRouter<never, Message>) => PrefixCommandRouter<Database, Message>
      }
    | {
          readonly prefix: string
          readonly commands: (router: PrefixCommandRouter<never, Message>) => PrefixCommandRouter<Metrics, Message>
      }
declare const unionRouterOptions: UnionRouterOptions

export const unionRouterRun = runBot({ token: undefined, commands: unionRouterOptions })
export const unionRouterRunRequires: Assert<Equal<Requirements<typeof unionRouterRun>, Database | Metrics>> = true
export const unionRouterTest = createTestBot({ commands: unionRouterOptions })
export const unionRouterTestRequires: Assert<Equal<Requirements<typeof unionRouterTest>, Database | Metrics>> = true
const unionRouterDefined = defineBot({ commands: unionRouterOptions })
export const unionRouterDefinedRun = runBot({ token: undefined, ...unionRouterDefined })
export const unionRouterDefinedRunRequires: Assert<
    Equal<Requirements<typeof unionRouterDefinedRun>, Database | Metrics>
> = true
export const unionRouterDefinedTest = createTestBot(unionRouterDefined)
export const unionRouterDefinedTestRequires: Assert<
    Equal<Requirements<typeof unionRouterDefinedTest>, Database | Metrics>
> = true

// Union router callback with selected messageFields keeps every branch's services
type SelectedUnionRouterOptions =
    | {
          readonly prefix: string
          readonly commands: (
              router: PrefixCommandRouter<never, EmbedsOnly>,
          ) => PrefixCommandRouter<Database, EmbedsOnly>
      }
    | {
          readonly prefix: string
          readonly commands: (
              router: PrefixCommandRouter<never, EmbedsOnly>,
          ) => PrefixCommandRouter<Metrics, EmbedsOnly>
      }
declare const selectedUnionRouterOptions: SelectedUnionRouterOptions
export const selectedUnionRouterRun = runBot({
    token: undefined,
    messageFields: ["embeds"],
    commands: selectedUnionRouterOptions,
})
export const selectedUnionRouterRunRequires: Assert<
    Equal<Requirements<typeof selectedUnionRouterRun>, Database | Metrics>
> = true

// Malformed/void router callbacks are rejected on commands.commands across defineBot, runBot and createTestBot
export const voidCallbackRun = runBot({
    token: undefined,
    commands: {
        prefix: "!",
        // @ts-expect-error Forgetting to return the registered router is rejected
        commands: (router) => {
            router.register({ name: "ping", execute: () => Effect.void })
        },
    },
})
export const voidCallbackDefine = defineBot({
    commands: {
        prefix: "!",
        // @ts-expect-error Forgetting to return the registered router is rejected
        commands: (router) => {
            router.register({ name: "ping", execute: () => Effect.void })
        },
    },
})
export const voidCallbackTest = createTestBot({
    commands: {
        prefix: "!",
        // @ts-expect-error Forgetting to return the registered router is rejected
        commands: (router) => {
            router.register({ name: "ping", execute: () => Effect.void })
        },
    },
})
export const badReturnCallbackRun = runBot({
    token: undefined,
    commands: {
        prefix: "!",
        // @ts-expect-error A function returning a non-router value is rejected
        commands: () => 123,
    },
})
export const badReturnCallbackDefine = defineBot({
    commands: {
        prefix: "!",
        // @ts-expect-error A function returning a non-router value is rejected
        commands: () => 123,
    },
})
export const badReturnCallbackTest = createTestBot({
    commands: {
        prefix: "!",
        // @ts-expect-error A function returning a non-router value is rejected
        commands: () => 123,
    },
})

// Empty batches, Function-named string command keys (bind, call, apply) and valid router callbacks keep working
export const emptyBatchRun = runBot({ token: undefined, commands: { prefix: "!", commands: {} } })
export const emptyBatchDefine = defineBot({ commands: { prefix: "!", commands: {} } })
export const emptyBatchTest = createTestBot({ commands: { prefix: "!", commands: {} } })
export const functionNamedCommandsRun = runBot({
    token: undefined,
    commands: {
        prefix: "!",
        commands: {
            bind: { execute: () => Database.use((database) => database.prefix) },
            call: { execute: () => Metrics.use((metrics) => metrics.count) },
            apply: { execute: () => Effect.void },
        },
    },
})
export const functionNamedCommandsRequires: Assert<
    Equal<Requirements<typeof functionNamedCommandsRun>, Database | Metrics>
> = true
export const validCallbackDefine = defineBot({
    commands: {
        prefix: "!",
        commands: (router) =>
            router.register({ name: "ping", execute: () => Database.use((database) => database.prefix) }),
    },
})
export const validCallbackRun = runBot({ token: undefined, ...validCallbackDefine })
export const validCallbackRunRequires: Assert<Equal<Requirements<typeof validCallbackRun>, Database>> = true
export const validCallbackTest = createTestBot(validCallbackDefine)
export const validCallbackTestRequires: Assert<Equal<Requirements<typeof validCallbackTest>, Database>> = true
export const directInlineCallbackRun = runBot({
    token: undefined,
    commands: {
        prefix: "!",
        commands: (router) =>
            router
                .register({ name: "ping", execute: () => Database.use((database) => database.prefix) })
                .registerMany({ count: { execute: () => Metrics.use((metrics) => metrics.count) } }),
    },
})
export const directInlineCallbackRunRequires: Assert<
    Equal<Requirements<typeof directInlineCallbackRun>, Database | Metrics>
> = true
export const directInlineCallbackTest = createTestBot({
    commands: {
        prefix: "!",
        commands: (router) =>
            router.register({ name: "ping", execute: () => Database.use((database) => database.prefix) }),
    },
})
export const directInlineCallbackTestRequires: Assert<Equal<Requirements<typeof directInlineCallbackTest>, Database>> =
    true
export const explicitRouterServicesTooNarrow = runBot<
    undefined,
    unknown,
    Readonly<Record<string, unknown>>,
    BotCommandEntries<Readonly<Record<string, unknown>>>,
    Database
>({
    token: undefined,
    commands: {
        prefix: "!",
        // @ts-expect-error Metrics is not in explicit RouterServices
        commands: (router) =>
            router.register({ name: "count", execute: () => Metrics.use((metrics) => metrics.count) }),
    },
})

// Heterogeneous afterParse arrays in register allow mixing guards.canManage and custom guards with distinct errors and services
export const heterogeneousAfterParseCanManage = commands.create({ prefix: "!" }).register({
    name: "kick",
    guard: guards.guildOnly(),
    arguments: { target: { type: "member" } },
    afterParse: [
        guards.canManage("target"),
        ({ message, values }) => {
            const guildId: Assert<Equal<typeof message.guildId, string>> = true
            const target: Assert<Equal<typeof values.target, MemberReference>> = true
            void [guildId, target]
            return Auth.use((auth) => auth.allowed).pipe(
                Effect.flatMap((allowed) => (allowed ? Effect.succeed(true as const) : Effect.fail(new AuthError()))),
            )
        },
    ],
    execute: ({ message, values }) => {
        const guildId: Assert<Equal<typeof message.guildId, string>> = true
        const target: Assert<Equal<typeof values.target, MemberReference>> = true
        void [guildId, target]
        return Database.use((database) => database.prefix)
    },
})
export const heterogeneousAfterParseCanManageRequires: Assert<
    Equal<RouterServices<typeof heterogeneousAfterParseCanManage>, Auth | Database>
> = true

export const heterogeneousAfterParseTwoCustom = commands.create({ prefix: "!" }).register({
    name: "audit",
    arguments: { note: { type: "text" } },
    afterParse: [
        ({ values }) => {
            const note: Assert<Equal<typeof values.note, string>> = true
            void note
            return Database.use((database) => database.prefix).pipe(Effect.andThen(Effect.fail(new DbError())))
        },
        () => Metrics.use((metrics) => metrics.count).pipe(Effect.andThen(Effect.fail(new ReplyError()))),
    ],
    execute: () => Audit.use((audit) => audit.note),
})
export const heterogeneousAfterParseTwoCustomRequires: Assert<
    Equal<RouterServices<typeof heterogeneousAfterParseTwoCustom>, Database | Metrics | Audit>
> = true

// Explicit <E, R2> bounds still reject disallowed afterParse services and errors
export const explicitAfterParseTooNarrowService = commands.create({ prefix: "!" }).register<DbError, Database>({
    name: "boundedService",
    // @ts-expect-error Metrics is not in explicit R2
    // @effect-diagnostics-next-line missingEffectContext:off
    afterParse: [() => Metrics.use((metrics) => metrics.count).pipe(Effect.as(true as const))],
    execute: () => Database.use((database) => database.prefix),
})
export const explicitAfterParseTooNarrowError = commands.create({ prefix: "!" }).register<DbError, never>({
    name: "boundedError",
    // @ts-expect-error AuthError is not in explicit E
    // @effect-diagnostics-next-line missingEffectError:off
    afterParse: [() => Effect.fail(new AuthError())],
    execute: () => Effect.fail(new DbError()),
})

// guards.canManage still rejects missing or non-member argument names inside heterogeneous afterParse arrays
commands.create({ prefix: "!" }).register({
    name: "badCanManageName",
    arguments: { target: { type: "member" } },
    // @ts-expect-error "member" is not declared in arguments
    afterParse: [guards.canManage("member"), () => Effect.succeed(true as const)],
    execute: () => Effect.void,
})
commands.create({ prefix: "!" }).register({
    name: "badCanManageType",
    arguments: { target: { type: "text" } },
    // @ts-expect-error "target" converts to string, not MemberReference
    afterParse: [guards.canManage("target"), () => Effect.succeed(true as const)],
    execute: () => Effect.void,
})
