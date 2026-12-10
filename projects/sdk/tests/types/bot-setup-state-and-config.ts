// Compile-only check, run by the test typecheck: Typed setup state flows through defineBot and runBot into events,
// commands (preserving argument schemas and guard narrowing) and teardown, while void/omitted setup stays backwards
// compatible; Effect runBot accepts Config tokens and Layer composition with exact error and service inference
import { Config, Context, Data, Effect, Layer, type Redacted, type Scope } from "effect"
import { ok, okAsync } from "neverthrow"
import {
    commands,
    defineBot,
    guards,
    runBot,
    type BotEventContext,
    type BotEventHandler,
    type BotEventOptions,
    type BotEvents,
    type BotOptions,
    type Message,
    type PrefixCommandContext,
    type SelectedMessage,
} from "../../src/index.js"
import {
    commands as nativeCommands,
    defineBot as defineNativeBot,
    guards as nativeGuards,
    runBot as runNativeBot,
    type BotEventContext as NativeBotEventContext,
    type BotEventHandler as NativeBotEventHandler,
    type BotEventOptions as NativeBotEventOptions,
    type BotEvents as NativeBotEvents,
    type BotOptions as NativeBotOptions,
    type PrefixCommandContext as NativePrefixCommandContext,
} from "../../src/effect.js"
import { createTestBot as createNativeTestBot, runTestBot } from "../../src/effect-testing.js"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Assert<T extends true> = T
type EffectError<T> = T extends Effect.Effect<unknown, infer E, unknown> ? E : never
type EffectServices<T> = T extends Effect.Effect<unknown, unknown, infer R> ? Exclude<R, Scope.Scope> : never

interface DbState {
    readonly poolName: string
    count: number
}

// 1. Default API: sync, Promise, Result and ResultAsync setup state flow into events, commands and teardown
export function defaultSetupStateTypes(token: string | undefined) {
    const defined = defineBot({
        messageFields: ["embeds"],
        setup: async (_client, { signal }) => {
            const sig: Assert<Equal<typeof signal, AbortSignal>> = true
            void sig
            return okAsync<DbState, Error>({ poolName: "main", count: 0 })
        },
        events: {
            messageCreate: ({ message, reply, state }) => {
                const msgCheck: Assert<Equal<typeof message, SelectedMessage<readonly ["embeds"]>>> = true
                const stateCheck: Assert<Equal<typeof state, DbState>> = true
                void [msgCheck, stateCheck]
                return reply(state.poolName)
            },
            guildCreate: {
                concurrency: 2,
                handler: ({ event, state }) => {
                    const stateCheck: Assert<Equal<typeof state, DbState>> = true
                    void [event.id, stateCheck]
                },
            },
        },
        commands: {
            prefix: "!",
            use: [
                async ({ state }, next) => {
                    const stateCheck: Assert<Equal<typeof state, DbState>> = true
                    void stateCheck
                    await next()
                },
            ],
            onUnmatched: ({ state }) => {
                const stateCheck: Assert<Equal<typeof state, DbState>> = true
                void stateCheck
            },
            onReject: ({ state }) => {
                const stateCheck: Assert<Equal<typeof state, DbState>> = true
                void stateCheck
            },
            commands: {
                stats: {
                    guard: guards.guildOnly(),
                    arguments: { limit: { type: "integer", default: 10 } },
                    afterParse: ({ values, message, state }) => {
                        const limitCheck: Assert<Equal<typeof values.limit, number>> = true
                        const guildCheck: Assert<Equal<typeof message.guildId, string>> = true
                        const stateCheck: Assert<Equal<typeof state, DbState>> = true
                        void [limitCheck, guildCheck, stateCheck]
                        return true
                    },
                    cooldown: {
                        durationMs: 1_000,
                        key: ({ message, state }) => `${state.poolName}:${message.guildId}`,
                    },
                    execute: ({ reply, values, message, state }) => {
                        const limitCheck: Assert<Equal<typeof values.limit, number>> = true
                        const guildCheck: Assert<Equal<typeof message.guildId, string>> = true
                        const stateCheck: Assert<Equal<typeof state, DbState>> = true
                        void [limitCheck, guildCheck, stateCheck]
                        return reply(`${state.poolName}:${values.limit}`)
                    },
                },
                guarded: {
                    guard: ({ state }) => state.count >= 0,
                    execute: ({ state }) => state.poolName,
                },
            },
        },
        teardown: (_client, state) => {
            const stateCheck: Assert<Equal<typeof state, DbState | undefined>> = true
            void stateCheck
        },
    })

    // Spreading defined into runBot preserves setup state for additional teardown / events
    const spreadRun = runBot({
        token,
        ...defined,
        teardown: (_client, state) => {
            const stateCheck: Assert<Equal<typeof state, DbState | undefined>> = true
            void stateCheck
        },
    })

    // Sync Result unwraps cleanly too
    const syncResultRun = runBot({
        token,
        setup: () => ok({ flag: true }),
        events: {
            messageCreate: ({ state }) => {
                const flagCheck: Assert<Equal<typeof state, { flag: boolean }>> = true
                void flagCheck
            },
        },
    })

    // Void setup omits state from context
    const voidRun = runBot({
        token,
        setup: () => {
            // void
        },
        events: {
            messageCreate: (ctx) => {
                // @ts-expect-error Void setup adds no state property to event context
                void ctx.state
            },
        },
    })

    // Explicit exported BotEventContext / BotEventHandler / BotEventOptions / BotEvents annotations keep working
    const explicitCtx: BotEventHandler<"messageCreate", Message, DbState> = (
        ctx: BotEventContext<"messageCreate", Message, DbState>,
    ) => ctx.state.poolName
    const explicitOpts: BotEventOptions<"guildCreate", Message, DbState> = {
        handler: (ctx) => ctx.state.count,
    }
    const explicitEvents: BotEvents<Message, DbState> = {
        messageCreate: explicitCtx,
        guildCreate: explicitOpts,
    }

    // Annotated BotOptions remains assignable to runBot
    const annotatedOptions: BotOptions = {
        token,
        events: { messageCreate: ({ message }) => void message.id },
        teardown: (client) => void client.state,
    }
    const annotatedRun = runBot(annotatedOptions)

    return { spreadRun, syncResultRun, voidRun, explicitEvents, annotatedRun }
}

// 2. Effect API: setup state, Config token and Layer composition
class Database extends Context.Service<Database, { readonly query: Effect.Effect<string> }>()("TypeTestDatabase") {}
class LoggerSvc extends Context.Service<LoggerSvc, { readonly info: (msg: string) => Effect.Effect<void> }>()(
    "TypeTestLoggerSvc",
) {}
class Metrics extends Context.Service<Metrics, { readonly inc: (name: string) => Effect.Effect<void> }>()(
    "TypeTestMetrics",
) {}
class Alpha extends Context.Service<Alpha, { readonly label: string }>()("TypeTestAlpha") {}
class InitError extends Data.TaggedError("InitError")<{}> {}

export function effectSetupConfigAndLayerTypes(
    plainToken: string | undefined,
    redactedToken: Redacted.Redacted<string>,
    dbLayer: Layer.Layer<Database, InitError, LoggerSvc>,
) {
    const defined = defineNativeBot({
        setup: () =>
            Effect.gen(function* () {
                const db = yield* Database
                return { db, started: true }
            }),
        events: {
            messageCreate: ({ state }) =>
                Effect.gen(function* () {
                    const startedCheck: Assert<Equal<typeof state.started, boolean>> = true
                    void startedCheck
                    yield* state.db.query
                }),
        },
        commands: {
            prefix: "!",
            commands: {
                check: {
                    guard: nativeGuards.guildOnly(),
                    arguments: { count: { type: "integer", default: 1 } },
                    execute: ({ reply, values, message, state }) => {
                        const countCheck: Assert<Equal<typeof values.count, number>> = true
                        const guildCheck: Assert<Equal<typeof message.guildId, string>> = true
                        const startedCheck: Assert<Equal<typeof state.started, boolean>> = true
                        void [countCheck, guildCheck, startedCheck]
                        return reply(`${values.count}:${state.started}`)
                    },
                },
            },
        },
        teardown: (_client, state) =>
            Effect.sync(() => {
                const stateCheck: Assert<
                    Equal<typeof state, { db: { readonly query: Effect.Effect<string> }; started: boolean } | undefined>
                > = true
                void stateCheck
            }),
    })

    // Plain string / Redacted token does NOT add ConfigError to E
    const plainRun = runNativeBot({ token: plainToken, ...defined })
    const plainNoConfigError: Assert<Equal<Extract<EffectError<typeof plainRun>, Config.ConfigError>, never>> = true
    const plainServices: Assert<Equal<EffectServices<typeof plainRun>, Database>> = true

    const redactedRun = runNativeBot({ token: redactedToken, ...defined })
    const redactedNoConfigError: Assert<Equal<Extract<EffectError<typeof redactedRun>, Config.ConfigError>, never>> =
        true

    // Config token adds ConfigError to E
    const configRun = runNativeBot({ token: Config.Redacted("FLUXER_BOT_TOKEN"), ...defined })
    const configHasConfigError: Assert<
        Equal<Extract<EffectError<typeof configRun>, Config.ConfigError>, Config.ConfigError>
    > = true

    // Layer removes LayerOut (Database), adds LayerIn (LoggerSvc) to R, and adds LayerError (InitError) to E
    const layeredRun = runNativeBot({
        token: Config.String("FLUXER_BOT_TOKEN"),
        layer: dbLayer,
        ...defined,
    })
    const layeredServices: Assert<Equal<EffectServices<typeof layeredRun>, LoggerSvc>> = true
    const layeredHasInitError: Assert<Equal<Extract<EffectError<typeof layeredRun>, InitError>, InitError>> = true
    const layeredHasConfigError: Assert<
        Equal<Extract<EffectError<typeof layeredRun>, Config.ConfigError>, Config.ConfigError>
    > = true

    // Explicit exported native event annotations keep working
    const nativeHandler: NativeBotEventHandler<"messageCreate", never, never, Message, DbState> = (
        ctx: NativeBotEventContext<"messageCreate", Message, DbState>,
    ) => Effect.succeed(ctx.state.poolName)
    const nativeOptions: NativeBotEventOptions<"guildCreate", never, never, Message, DbState> = {
        handler: (ctx) => Effect.succeed(ctx.state.count),
    }
    const nativeEvents: NativeBotEvents<never, never, Message, DbState> = {
        messageCreate: nativeHandler,
        guildCreate: nativeOptions,
    }

    // Annotated native BotOptions remains assignable to runBot and keeps its event services
    const annotatedNativeOptions: NativeBotOptions<never, Database> = {
        token: plainToken,
        events: { messageCreate: () => Effect.as(Database, undefined) },
        teardown: (client) => Effect.sync(() => void client.state),
    }
    const annotatedNativeRun = runNativeBot(annotatedNativeOptions)
    const annotatedNativeServices: Assert<Equal<EffectServices<typeof annotatedNativeRun>, Database>> = true

    return {
        plainNoConfigError,
        plainServices,
        redactedNoConfigError,
        configHasConfigError,
        layeredServices,
        layeredHasInitError,
        layeredHasConfigError,
        nativeEvents,
        annotatedNativeServices,
    }
}

// 3. Router-builder callback state typing, dynamic guards with state/Message, and runTestBot R enforcement
export function redTeamDxTypeChecks(
    dbLive: Layer.Layer<Database, never, never>,
    loggerLive: Layer.Layer<LoggerSvc, never, never>,
): void {
    // Default router-builder callback + dynamic guards reading setup state & full Message without casts
    const defaultRouterBot = defineBot({
        setup: () => ({ roleId: "100", channelId: "200" }),
        commands: {
            prefix: "!",
            commands: (router) =>
                router
                    .registerGroup({
                        name: "mod",
                        guard: guards.requireRoles((ctx) => {
                            const roleCheck: Assert<Equal<typeof ctx.state.roleId, string>> = true
                            const guildCheck: Assert<Equal<typeof ctx.message.guildId, string>> = true
                            const contentCheck: Assert<Equal<typeof ctx.message.content, string>> = true
                            void [roleCheck, guildCheck, contentCheck]
                            return [ctx.state.roleId]
                        }),
                    })
                    .register(
                        {
                            name: "warn",
                            guard: [
                                guards.requireRoles((ctx) => [ctx.state.roleId]),
                                guards.channelOnly((ctx) => {
                                    const channelCheck: Assert<Equal<typeof ctx.state.channelId, string>> = true
                                    const contentCheck: Assert<Equal<typeof ctx.message.content, string>> = true
                                    void [channelCheck, contentCheck]
                                    return ctx.state.channelId
                                }),
                            ],
                            execute: (ctx) => {
                                const stateCheck: Assert<Equal<typeof ctx.state.roleId, string>> = true
                                const guildCheck: Assert<Equal<typeof ctx.message.guildId, string>> = true
                                void [stateCheck, guildCheck]
                                return ctx.reply(ctx.state.roleId)
                            },
                        },
                        { group: ["mod"] },
                    ),
        },
    })

    // Effect router-builder callback + dynamic guards reading setup state & full Message without casts
    const effectRouterBot = defineNativeBot({
        setup: () => Effect.succeed({ roleId: "100", channelId: "200" }),
        commands: {
            prefix: "!",
            commands: (router) =>
                router
                    .registerGroup({
                        name: "mod",
                        guard: nativeGuards.requireRoles((ctx) =>
                            Database.use((db) =>
                                Effect.map(db.query, () => {
                                    const roleCheck: Assert<Equal<typeof ctx.state.roleId, string>> = true
                                    const guildCheck: Assert<Equal<typeof ctx.message.guildId, string>> = true
                                    const contentCheck: Assert<Equal<typeof ctx.message.content, string>> = true
                                    void [roleCheck, guildCheck, contentCheck]
                                    return [ctx.state.roleId]
                                }),
                            ),
                        ),
                    })
                    .register(
                        {
                            name: "warn",
                            guard: [
                                nativeGuards.requireRoles((ctx) => [ctx.state.roleId]),
                                nativeGuards.channelOnly((ctx) => {
                                    const channelCheck: Assert<Equal<typeof ctx.state.channelId, string>> = true
                                    const contentCheck: Assert<Equal<typeof ctx.message.content, string>> = true
                                    void [channelCheck, contentCheck]
                                    return ctx.state.channelId
                                }),
                            ],
                            execute: (ctx) => {
                                const stateCheck: Assert<Equal<typeof ctx.state.roleId, string>> = true
                                const guildCheck: Assert<Equal<typeof ctx.message.guildId, string>> = true
                                void [stateCheck, guildCheck]
                                return ctx.reply(ctx.state.roleId)
                            },
                        },
                        { group: ["mod"] },
                    ),
        },
    })

    // Effect defineBot with Config token + layer works directly in createTestBot and runTestBot without extra layer
    const selfContainedBot = defineNativeBot({
        token: Config.Redacted("FLUXER_BOT_TOKEN"),
        layer: dbLive,
        commands: {
            prefix: "!",
            commands: {
                query: {
                    execute: ({ reply }) =>
                        Effect.flatMap(
                            Database.use((db) => db.query),
                            (res) => reply(res),
                        ),
                },
            },
        },
    })
    const selfContainedTest = createNativeTestBot(selfContainedBot)
    const selfContainedServices: Assert<Equal<EffectServices<typeof selfContainedTest>, never>> = true
    const selfContainedRun = runTestBot(selfContainedBot, (test) => test.say("!query"))

    // Zero-service bot keeps 2-argument runTestBot ergonomics
    const zeroServiceBot = defineNativeBot({
        commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Pong!") } } },
    })
    const zeroServiceRun = runTestBot(zeroServiceBot, (test) => test.say("!ping"))

    // Service-requiring bot requires a matching layer in runTestBot
    const dbBot = defineNativeBot({
        commands: {
            prefix: "!",
            commands: {
                query: {
                    execute: ({ reply }) =>
                        Effect.flatMap(
                            Database.use((db) => db.query),
                            (res) => reply(res),
                        ),
                },
            },
        },
    })
    // @ts-expect-error Service-requiring bot cannot omit options.layer in runTestBot
    const missingLayerRun = runTestBot(dbBot, (test) => test.say("!query"))
    // @ts-expect-error Service-requiring bot rejects a layer that does not provide Database
    const wrongLayerRun = runTestBot(dbBot, (test) => test.say("!query"), { layer: loggerLive })
    const validLayerRun = runTestBot(dbBot, (test) => test.say("!query"), { layer: dbLive })

    // Keyed commands with dynamic requireRoles/channelOnly reading setup state & full Message without casts
    type ModState = { readonly roleId: string; readonly channelId: string }
    const keyedDefaultBot = defineBot({
        setup: (): ModState => ({ roleId: "100", channelId: "200" }),
        commands: {
            prefix: "!",
            commands: {
                mod: {
                    guard: [
                        guards.requireRoles<PrefixCommandContext<Message> & { readonly state: ModState }>((ctx) => {
                            const contentCheck: Assert<Equal<typeof ctx.message.content, string>> = true
                            const guildCheck: Assert<Equal<typeof ctx.message.guildId, string>> = true
                            void [contentCheck, guildCheck]
                            return [ctx.state.roleId]
                        }),
                        guards.channelOnly<PrefixCommandContext<Message> & { readonly state: ModState }>((ctx) => {
                            const contentCheck: Assert<Equal<typeof ctx.message.content, string>> = true
                            void contentCheck
                            return ctx.state.channelId
                        }),
                    ],
                    execute: ({ message, state, reply }) => {
                        const guildCheck: Assert<Equal<typeof message.guildId, string>> = true
                        const stateCheck: Assert<Equal<typeof state.roleId, string>> = true
                        void [guildCheck, stateCheck]
                        return reply(state.channelId)
                    },
                },
            },
        },
    })
    const keyedEffectBot = defineNativeBot({
        setup: (): Effect.Effect<ModState> => Effect.succeed({ roleId: "100", channelId: "200" }),
        commands: {
            prefix: "!",
            commands: {
                mod: {
                    guard: [
                        nativeGuards.requireRoles<
                            never,
                            never,
                            NativePrefixCommandContext<Message> & { readonly state: ModState }
                        >((ctx) => {
                            const contentCheck: Assert<Equal<typeof ctx.message.content, string>> = true
                            const guildCheck: Assert<Equal<typeof ctx.message.guildId, string>> = true
                            void [contentCheck, guildCheck]
                            return [ctx.state.roleId]
                        }),
                        nativeGuards.channelOnly<
                            never,
                            never,
                            NativePrefixCommandContext<Message> & { readonly state: ModState }
                        >((ctx) => {
                            const contentCheck: Assert<Equal<typeof ctx.message.content, string>> = true
                            void contentCheck
                            return ctx.state.channelId
                        }),
                    ],
                    execute: ({ message, state, reply }) => {
                        const guildCheck: Assert<Equal<typeof message.guildId, string>> = true
                        const stateCheck: Assert<Equal<typeof state.roleId, string>> = true
                        void [guildCheck, stateCheck]
                        return reply(state.channelId)
                    },
                },
            },
        },
    })

    // Standalone dynamic guards with full Message on plain routers (no casts)
    const plainDefaultRouter = commands.create({ prefix: "!" }).register({
        name: "plain",
        guard: [guards.requireRoles((ctx) => [ctx.message.content]), guards.channelOnly((ctx) => ctx.message.content)],
        execute: ({ message }) => {
            const g: Assert<Equal<typeof message.guildId, string>> = true
            void g
        },
    })
    const plainEffectRouter = nativeCommands.create({ prefix: "!" }).register({
        name: "plain",
        guard: [
            nativeGuards.requireRoles((ctx) => [ctx.message.content]),
            nativeGuards.channelOnly((ctx) => ctx.message.content),
        ],
        execute: ({ message }) => {
            const g: Assert<Equal<typeof message.guildId, string>> = true
            void g
            return Effect.void
        },
    })

    void [
        defaultRouterBot,
        effectRouterBot,
        keyedDefaultBot,
        keyedEffectBot,
        plainDefaultRouter,
        plainEffectRouter,
        selfContainedServices,
        selfContainedRun,
        zeroServiceRun,
        missingLayerRun,
        wrongLayerRun,
        validLayerRun,
    ]
}

// 4. runTestBot back-inference regression checks: multi-service router-builder, setup, partitionReady and superset layers
export function runTestBotMultiServiceAndSupersetChecks(
    dbLayer: Layer.Layer<Database, never, never>,
    metricsLayer: Layer.Layer<Metrics, never, never>,
    alphaLayer: Layer.Layer<Alpha, never, never>,
): void {
    // (a) Router-builder without setup needing 2 services (Database | Metrics)
    const routerNoSetupBot = defineNativeBot({
        commands: {
            prefix: "!",
            commands: (router) =>
                router.register({
                    name: "stats",
                    execute: ({ reply }) =>
                        Effect.gen(function* () {
                            const db = yield* Database
                            const metrics = yield* Metrics
                            yield* metrics.inc("stats")
                            const value = yield* db.query
                            return yield* reply(value)
                        }),
                }),
        },
    })
    const aValid = runTestBot(routerNoSetupBot, (test) => test.say("!stats"), {
        layer: Layer.mergeAll(dbLayer, metricsLayer),
    })
    // @ts-expect-error Router-builder bot needing Database | Metrics cannot omit options.layer
    const aMissingAll = runTestBot(routerNoSetupBot, (test) => test.say("!stats"))
    // @ts-expect-error Router-builder bot needing Database | Metrics rejects layer missing Metrics
    const aMissingMetrics = runTestBot(routerNoSetupBot, (test) => test.say("!stats"), { layer: dbLayer })
    // @ts-expect-error Router-builder bot needing Database | Metrics rejects layer missing Database
    const aMissingDb = runTestBot(routerNoSetupBot, (test) => test.say("!stats"), { layer: metricsLayer })

    // (b) Router-builder with setup needing 2 services (Database | Metrics)
    const routerWithSetupBot = defineNativeBot({
        setup: () => Effect.succeed({ tag: "ready" }),
        commands: {
            prefix: "!",
            commands: (router) =>
                router.register({
                    name: "stats",
                    execute: ({ reply, state }) =>
                        Effect.gen(function* () {
                            const tagCheck: Assert<Equal<typeof state.tag, string>> = true
                            void tagCheck
                            const db = yield* Database
                            const metrics = yield* Metrics
                            yield* metrics.inc(state.tag)
                            const value = yield* db.query
                            return yield* reply(value)
                        }),
                }),
        },
    })
    const bValid = runTestBot(routerWithSetupBot, (test) => test.say("!stats"), {
        layer: Layer.mergeAll(dbLayer, metricsLayer),
    })
    // @ts-expect-error Router-builder bot with setup needing Database | Metrics cannot omit options.layer
    const bMissingAll = runTestBot(routerWithSetupBot, (test) => test.say("!stats"))
    // @ts-expect-error Router-builder bot with setup needing Database | Metrics rejects layer missing Metrics
    const bMissingMetrics = runTestBot(routerWithSetupBot, (test) => test.say("!stats"), { layer: dbLayer })
    // @ts-expect-error Router-builder bot with setup needing Database | Metrics rejects layer missing Database
    const bMissingDb = runTestBot(routerWithSetupBot, (test) => test.say("!stats"), { layer: metricsLayer })

    // (c) commands.partitionReady needing 2 services (Database | Metrics)
    const partitionReadyBot = defineNativeBot({
        commands: {
            prefix: "!",
            partition: (message) => message.channelId,
            partitionReady: () =>
                Effect.gen(function* () {
                    const db = yield* Database
                    const metrics = yield* Metrics
                    yield* db.query
                    yield* metrics.inc("ready")
                }),
            commands: {
                ping: {
                    execute: ({ reply }) => reply("pong"),
                },
            },
        },
    })
    const cValid = runTestBot(partitionReadyBot, (test) => test.say("!ping"), {
        layer: Layer.mergeAll(dbLayer, metricsLayer),
    })
    // @ts-expect-error partitionReady bot needing Database | Metrics cannot omit options.layer
    const cMissingAll = runTestBot(partitionReadyBot, (test) => test.say("!ping"))
    // @ts-expect-error partitionReady bot needing Database | Metrics rejects layer missing Metrics
    const cMissingMetrics = runTestBot(partitionReadyBot, (test) => test.say("!ping"), { layer: dbLayer })
    // @ts-expect-error partitionReady bot needing Database | Metrics rejects layer missing Database
    const cMissingDb = runTestBot(partitionReadyBot, (test) => test.say("!ping"), { layer: metricsLayer })

    // (d) 1-service router bot (Database) whose test layer supplies a superset Layer.mergeAll(alphaLayer, dbLayer)
    const oneServiceRouterBot = defineNativeBot({
        commands: {
            prefix: "!",
            commands: (router) =>
                router.register({
                    name: "query",
                    execute: ({ reply }) =>
                        Effect.flatMap(
                            Database.use((db) => db.query),
                            reply,
                        ),
                }),
        },
    })
    const dExact = runTestBot(oneServiceRouterBot, (test) => test.say("!query"), { layer: dbLayer })
    const dSuperset = runTestBot(oneServiceRouterBot, (test) => test.say("!query"), {
        layer: Layer.mergeAll(alphaLayer, dbLayer),
    })
    // @ts-expect-error 1-service router bot rejects a layer that supplies only Alpha
    const dWrong = runTestBot(oneServiceRouterBot, (test) => test.say("!query"), { layer: alphaLayer })
    // @ts-expect-error 1-service router bot cannot omit options.layer
    const dMissing = runTestBot(oneServiceRouterBot, (test) => test.say("!query"))

    // Inline router-builder object directly in runTestBot works without back-inference too
    const inlineMulti = runTestBot(
        {
            commands: {
                prefix: "!",
                commands: (router) =>
                    router.register({
                        name: "inline",
                        execute: ({ reply }) =>
                            Effect.gen(function* () {
                                const db = yield* Database
                                const metrics = yield* Metrics
                                yield* metrics.inc("inline")
                                return yield* reply(yield* db.query)
                            }),
                    }),
            },
        },
        (test) => test.say("!inline"),
        { layer: Layer.mergeAll(alphaLayer, dbLayer, metricsLayer) },
    )

    // (e) Zero-service bot whose run callback requires a service must require options.layer
    const plainBot = defineNativeBot({
        commands: {
            prefix: "!",
            commands: { ping: { execute: ({ reply }) => reply("pong") } },
        },
    })
    const eValid = runTestBot(plainBot, () => Effect.flatMap(Database, (db) => db.query), { layer: dbLayer })
    // @ts-expect-error run callback requiring Database cannot omit options
    const eMissingOptions = runTestBot(plainBot, () => Effect.flatMap(Database, (db) => db.query))
    // @ts-expect-error run callback requiring Database cannot omit options.layer
    const eMissingLayer = runTestBot(plainBot, () => Effect.flatMap(Database, (db) => db.query), { ready: true })

    void [
        aValid,
        aMissingAll,
        aMissingMetrics,
        aMissingDb,
        bValid,
        bMissingAll,
        bMissingMetrics,
        bMissingDb,
        cValid,
        cMissingAll,
        cMissingMetrics,
        cMissingDb,
        dExact,
        dSuperset,
        dWrong,
        dMissing,
        inlineMulti,
        eValid,
        eMissingOptions,
        eMissingLayer,
    ]
}
