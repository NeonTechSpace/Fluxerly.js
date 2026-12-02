// Compile-only check, run by the test typecheck: EffectSessionStore, EffectIdentifyCoordinator and ClientOptions.onError
// compose independent errors and services into the Effect environment union, teardown accepts scoped finalizers and
// services in runBot/createTestBot/TestBotOptions, and opcode 14 stageAudience/stageWatch enforce typed shapes
import { Config, Context, Effect, Redacted } from "effect"
import type * as Layer from "effect/Layer"
import type * as Scope from "effect/Scope"
import { createClient as createDefaultClient, type GuildSubscriptionInput } from "../../src/index.js"
import {
    createClient,
    defineBot,
    FluxerClient,
    runBot,
    supervisor,
    type BotOptions,
    type Client as NativeClient,
    type EffectIdentifyCoordinator,
    type EffectSessionStore,
    type EffectShardingOptions,
    type FluxerClientConfigOptions,
    type FluxerClientLayerOptions,
} from "../../src/effect.js"
import { createTestBot, createTestClient, FluxerTestClient, type TestBotOptions } from "../../src/effect-testing.js"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Assert<T extends true> = T
type EffectServices<T> = T extends Effect.Effect<unknown, unknown, infer R> ? R : never

class OnErrorService extends Context.Service<OnErrorService, { readonly report: () => void }>()("OnErrorService") {}
class IdentifyService extends Context.Service<IdentifyService, { readonly permit: () => void }>()("IdentifyService") {}
class LoadService extends Context.Service<LoadService, { readonly load: () => void }>()("LoadService") {}
class SaveService extends Context.Service<SaveService, { readonly save: () => void }>()("SaveService") {}
class ConfigureService extends Context.Service<ConfigureService, { readonly setup: () => void }>()(
    "ConfigureService",
) {}
class TeardownService extends Context.Service<TeardownService, { readonly close: () => void }>()("TeardownService") {}

type OnErrorServiceId = Context.Service.Identifier<typeof OnErrorService>
type IdentifyServiceId = Context.Service.Identifier<typeof IdentifyService>
type LoadServiceId = Context.Service.Identifier<typeof LoadService>
type SaveServiceId = Context.Service.Identifier<typeof SaveService>
type ConfigureServiceId = Context.Service.Identifier<typeof ConfigureService>
type TeardownServiceId = Context.Service.Identifier<typeof TeardownService>

type OnErrorFailure = { readonly _tag: "OnErrorFailure" }
type IdentifyFailure = { readonly _tag: "IdentifyFailure" }
type LoadFailure = { readonly _tag: "LoadFailure" }
type SaveFailure = { readonly _tag: "SaveFailure" }

export function independentShardingAndOnErrorComposition(token: Redacted.Redacted<string>) {
    // Annotated store with distinct load vs save error and service types
    const sessionStore: EffectSessionStore<LoadFailure, LoadServiceId, SaveFailure, SaveServiceId> = {
        load: () =>
            Effect.gen(function* () {
                const svc = yield* LoadService
                svc.load()
                if (Math.random() < 0) return yield* Effect.fail({ _tag: "LoadFailure" as const })
                return undefined
            }),
        save: () =>
            Effect.gen(function* () {
                const svc = yield* SaveService
                svc.save()
                if (Math.random() < 0) return yield* Effect.fail({ _tag: "SaveFailure" as const })
            }),
    }

    const identifyCoordinator: EffectIdentifyCoordinator<IdentifyFailure, IdentifyServiceId> = {
        permit: () =>
            Effect.gen(function* () {
                const svc = yield* IdentifyService
                svc.permit()
                if (Math.random() < 0) return yield* Effect.fail({ _tag: "IdentifyFailure" as const })
            }),
    }

    const shardingOptions: EffectShardingOptions<
        IdentifyFailure,
        IdentifyServiceId,
        LoadFailure,
        LoadServiceId,
        SaveFailure,
        SaveServiceId
    > = {
        totalShards: 2,
        identify: identifyCoordinator,
        sessions: sessionStore,
    }

    const onError = (): Effect.Effect<void, OnErrorFailure, OnErrorServiceId> =>
        Effect.gen(function* () {
            const svc = yield* OnErrorService
            svc.report()
            if (Math.random() < 0) return yield* Effect.fail({ _tag: "OnErrorFailure" as const })
        })

    const created = createClient({
        token,
        onError,
        sharding: shardingOptions,
    })

    // All four distinct service types union cleanly into createClient's environment alongside Scope
    const exactAnnotatedServices: Assert<
        Equal<
            EffectServices<typeof created>,
            Scope.Scope | OnErrorServiceId | IdentifyServiceId | LoadServiceId | SaveServiceId
        >
    > = true

    // Inline sharding object with distinct errors and services across onError, identify, load and save
    const inlineCreated = createClient({
        token,
        onError: () => Effect.andThen(OnErrorService, Effect.fail({ _tag: "OnErrorFailure" as const })),
        sharding: {
            totalShards: 2,
            identify: {
                permit: () => Effect.andThen(IdentifyService, Effect.fail({ _tag: "IdentifyFailure" as const })),
            },
            sessions: {
                load: () => Effect.andThen(LoadService, Effect.fail({ _tag: "LoadFailure" as const })),
                save: () => Effect.andThen(SaveService, Effect.fail({ _tag: "SaveFailure" as const })),
            },
        },
    })
    const exactInlineServices: Assert<
        Equal<
            EffectServices<typeof inlineCreated>,
            Scope.Scope | OnErrorServiceId | IdentifyServiceId | LoadServiceId | SaveServiceId
        >
    > = true

    // Mixed Promise load and Effect save compose without error conflicts
    const mixedTest = createTestClient({
        onError: () => Effect.andThen(OnErrorService, Effect.fail("err-onError" as const)),
        sharding: {
            totalShards: 1,
            sessions: {
                load: () => Promise.resolve(undefined),
                save: () => Effect.andThen(SaveService, Effect.fail("err-save" as const)),
            },
        },
    })
    const exactMixedTestServices: Assert<
        Equal<EffectServices<typeof mixedTest>, Scope.Scope | OnErrorServiceId | SaveServiceId>
    > = true

    const mixedLayer = FluxerTestClient.layer({
        onError: () =>
            Effect.andThen(
                OnErrorService,
                Effect.addFinalizer(() => Effect.void),
            ),
        sharding: {
            totalShards: 1,
            identify: identifyCoordinator,
            sessions: sessionStore,
        },
    })
    const exactMixedLayerServices: Assert<
        Equal<Layer.Services<typeof mixedLayer>, OnErrorServiceId | IdentifyServiceId | LoadServiceId | SaveServiceId>
    > = true

    // supervisor.child.run threads configure, onError, sessions.load and sessions.save independently and strips Scope
    const childRun = supervisor.child.run({
        token,
        clientOptions: {
            onError: () => Effect.andThen(OnErrorService, Effect.fail({ _tag: "OnErrorFailure" as const })),
            sharding: {
                sessions: {
                    load: () =>
                        Effect.gen(function* () {
                            yield* Effect.addFinalizer(() => Effect.void)
                            yield* LoadService
                            if (Math.random() < 0) return yield* Effect.fail({ _tag: "LoadFailure" as const })
                            return undefined
                        }),
                    save: () => Effect.andThen(SaveService, Effect.fail({ _tag: "SaveFailure" as const })),
                },
            },
        },
        configure: () =>
            Effect.andThen(
                ConfigureService,
                Effect.addFinalizer(() => Effect.void),
            ),
    })
    const exactChildRunServices: Assert<
        Equal<EffectServices<typeof childRun>, ConfigureServiceId | OnErrorServiceId | LoadServiceId | SaveServiceId>
    > = true

    // FluxerClient.layer and FluxerClient.layerConfig thread all four service slots independently and exclude Scope
    const layerOpts: FluxerClientLayerOptions<
        OnErrorFailure,
        OnErrorServiceId,
        IdentifyServiceId,
        LoadServiceId,
        SaveServiceId
    > = {
        token,
        onError,
        sharding: shardingOptions,
    }
    const clientLayer = FluxerClient.layer(layerOpts)
    const exactClientLayerServices: Assert<
        Equal<Layer.Services<typeof clientLayer>, OnErrorServiceId | IdentifyServiceId | LoadServiceId | SaveServiceId>
    > = true

    const inlineClientLayer = FluxerClient.layer({
        token,
        onError: () =>
            Effect.andThen(
                OnErrorService,
                Effect.addFinalizer(() => Effect.void),
            ),
        sharding: {
            totalShards: 2,
            identify: {
                permit: () => Effect.andThen(IdentifyService, Effect.fail({ _tag: "IdentifyFailure" as const })),
            },
            sessions: {
                load: () => Effect.andThen(LoadService, Effect.fail({ _tag: "LoadFailure" as const })),
                save: () => Effect.andThen(SaveService, Effect.fail({ _tag: "SaveFailure" as const })),
            },
        },
    })
    const exactInlineClientLayerServices: Assert<
        Equal<
            Layer.Services<typeof inlineClientLayer>,
            OnErrorServiceId | IdentifyServiceId | LoadServiceId | SaveServiceId
        >
    > = true

    const configOpts: FluxerClientConfigOptions<
        OnErrorFailure,
        OnErrorServiceId,
        IdentifyServiceId,
        LoadServiceId,
        SaveServiceId
    > = {
        token: Config.Redacted("FLUXER_BOT_TOKEN"),
        onError,
        sharding: shardingOptions,
    }
    const clientConfigLayer = FluxerClient.layerConfig(configOpts)
    const exactClientConfigLayerServices: Assert<
        Equal<
            Layer.Services<typeof clientConfigLayer>,
            OnErrorServiceId | IdentifyServiceId | LoadServiceId | SaveServiceId
        >
    > = true

    const inlineClientConfigLayer = FluxerClient.layerConfig({
        token: Config.Redacted("FLUXER_BOT_TOKEN"),
        onError: () =>
            Effect.andThen(
                OnErrorService,
                Effect.addFinalizer(() => Effect.void),
            ),
        sharding: {
            totalShards: 2,
            identify: {
                permit: () => Effect.andThen(IdentifyService, Effect.fail({ _tag: "IdentifyFailure" as const })),
            },
            sessions: {
                load: () => Effect.andThen(LoadService, Effect.fail({ _tag: "LoadFailure" as const })),
                save: () => Effect.andThen(SaveService, Effect.fail({ _tag: "SaveFailure" as const })),
            },
        },
    })
    const exactInlineClientConfigLayerServices: Assert<
        Equal<
            Layer.Services<typeof inlineClientConfigLayer>,
            OnErrorServiceId | IdentifyServiceId | LoadServiceId | SaveServiceId
        >
    > = true

    // BotOptions, defineBot, runBot and createTestBot thread all four sharding/onError services independently
    const annotatedBotOptions: BotOptions<
        never,
        never,
        OnErrorFailure,
        OnErrorServiceId,
        undefined,
        IdentifyServiceId,
        LoadServiceId,
        SaveServiceId
    > = {
        token,
        onError,
        sharding: shardingOptions,
    }
    const definedShardedBot = defineBot({
        onError: () =>
            Effect.andThen(
                OnErrorService,
                Effect.addFinalizer(() => Effect.void),
            ),
        sharding: {
            totalShards: 2,
            identify: {
                permit: () => Effect.andThen(IdentifyService, Effect.fail({ _tag: "IdentifyFailure" as const })),
            },
            sessions: {
                load: () => Effect.andThen(LoadService, Effect.fail({ _tag: "LoadFailure" as const })),
                save: () => Effect.andThen(SaveService, Effect.fail({ _tag: "SaveFailure" as const })),
            },
        },
        teardown: () =>
            Effect.andThen(
                TeardownService,
                Effect.addFinalizer(() => Effect.void),
            ),
    })

    const ranDefinedBot = runBot({ token, ...definedShardedBot })
    const exactRanDefinedBotServices: Assert<
        Equal<
            EffectServices<typeof ranDefinedBot>,
            OnErrorServiceId | IdentifyServiceId | LoadServiceId | SaveServiceId | TeardownServiceId
        >
    > = true

    const ranInlineBot = runBot({
        token,
        onError: () => Effect.andThen(OnErrorService, Effect.fail({ _tag: "OnErrorFailure" as const })),
        sharding: {
            totalShards: 2,
            identify: {
                permit: () =>
                    Effect.andThen(
                        IdentifyService,
                        Effect.addFinalizer(() => Effect.void),
                    ),
            },
            sessions: {
                load: () => Effect.andThen(LoadService, Effect.fail({ _tag: "LoadFailure" as const })),
                save: () => Effect.andThen(SaveService, Effect.fail({ _tag: "SaveFailure" as const })),
            },
        },
    })
    const exactRanInlineBotServices: Assert<
        Equal<EffectServices<typeof ranInlineBot>, OnErrorServiceId | IdentifyServiceId | LoadServiceId | SaveServiceId>
    > = true

    const testDefinedBot = createTestBot({ token, ...definedShardedBot })
    const exactTestDefinedBotServices: Assert<
        Equal<
            EffectServices<typeof testDefinedBot>,
            Scope.Scope | OnErrorServiceId | IdentifyServiceId | LoadServiceId | SaveServiceId | TeardownServiceId
        >
    > = true

    const testInlineBot = createTestBot({
        onError: () => Effect.andThen(OnErrorService, Effect.fail({ _tag: "OnErrorFailure" as const })),
        sharding: {
            totalShards: 2,
            identify: {
                permit: () =>
                    Effect.andThen(
                        IdentifyService,
                        Effect.addFinalizer(() => Effect.void),
                    ),
            },
            sessions: {
                load: () => Effect.andThen(LoadService, Effect.fail({ _tag: "LoadFailure" as const })),
                save: () => Effect.andThen(SaveService, Effect.fail({ _tag: "SaveFailure" as const })),
            },
        },
    })
    const exactTestInlineBotServices: Assert<
        Equal<
            EffectServices<typeof testInlineBot>,
            Scope.Scope | OnErrorServiceId | IdentifyServiceId | LoadServiceId | SaveServiceId
        >
    > = true

    return {
        exactAnnotatedServices,
        exactInlineServices,
        exactMixedTestServices,
        exactMixedLayerServices,
        exactChildRunServices,
        exactClientLayerServices,
        exactInlineClientLayerServices,
        exactClientConfigLayerServices,
        exactInlineClientConfigLayerServices,
        annotatedBotOptions,
        exactRanDefinedBotServices,
        exactRanInlineBotServices,
        exactTestDefinedBotServices,
        exactTestInlineBotServices,
    }
}

export function scopedTeardownAndTestBotOptions(token: Redacted.Redacted<string>) {
    const botOptions: TestBotOptions = {
        token,
        teardown: () => Effect.addFinalizer(() => Effect.void),
    }
    const fromOptions = createTestBot(botOptions)

    const defined = defineBot({
        teardown: (client) =>
            Effect.gen(function* () {
                const svc = yield* TeardownService
                yield* Effect.acquireRelease(
                    Effect.sync(() => client.state),
                    () => Effect.sync(() => svc.close()),
                )
            }),
    })

    const testBot = createTestBot({ token, ...defined })
    const runResult = runBot({ token, processSignals: false, ...defined })

    // Scope is provided internally to teardown, while TeardownService remains required
    const exactRunServices: Assert<Equal<EffectServices<typeof runResult>, TeardownServiceId>> = true
    const exactTestBotServices: Assert<Equal<EffectServices<typeof testBot>, Scope.Scope | TeardownServiceId>> = true

    // Scoped teardown with no extra services requires only Scope from createTestBot
    const scopedOnly = createTestBot({
        token,
        teardown: () => Effect.addFinalizer(() => Effect.void),
    })
    const exactScopedOnlyServices: Assert<Equal<EffectServices<typeof scopedOnly>, Scope.Scope>> = true

    return { fromOptions, exactRunServices, exactTestBotServices, exactScopedOnlyServices }
}

export function opcode14StageSubscriptionTypes(nativeClient: NativeClient, token: string) {
    const defaultClient = createDefaultClient({ token })

    const validEntry: GuildSubscriptionInput = {
        stageAudience: {
            "500": [
                [0, 99],
                [100, 199],
            ],
        },
        stageWatch: ["500", "501"],
    }
    const clearEntry: GuildSubscriptionInput = {
        stageAudience: {},
        stageWatch: [],
    }

    const defaultCall = defaultClient.gateway.updateSubscriptions({ "100": validEntry, "101": clearEntry })
    const nativeCall = nativeClient.gateway.updateSubscriptions({ "100": validEntry, "101": clearEntry })

    const invalidStageAudience: GuildSubscriptionInput = {
        // @ts-expect-error stageAudience requires [start, end] range tuples, not single numbers
        stageAudience: { "500": [[0]] },
    }
    const invalidStageWatch: GuildSubscriptionInput = {
        // @ts-expect-error stageWatch requires snowflake strings, not numbers
        stageWatch: [500],
    }

    return { defaultCall, nativeCall, invalidStageAudience, invalidStageWatch }
}
