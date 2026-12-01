// Compile-only check, run by the test typecheck (under both strict exactOptionalPropertyTypes and starter settings):
// PrefixCommandRouter.attach passes the router's message type M to options.partition in both entry points, and Effect
// EventHandlerOptions allows independent error and service types on onError and partitionReady across client.on,
// client.onMany and PrefixCommandRouter.attach without losing backwards compatibility for explicit type arguments
import { Context, Data, Effect, type Scope } from "effect"
import {
    commands as defaultCommands,
    type Client as DefaultClient,
    type Message,
    type SelectedMessage,
} from "../../src/index.js"
import {
    commands as nativeCommands,
    type Client as NativeClient,
    type EventHandlerOptions as NativeEventHandlerOptions,
} from "../../src/effect.js"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Assert<T extends true> = T
type Requirements<T> = T extends Effect.Effect<unknown, unknown, infer R> ? Exclude<R, Scope.Scope> : never
type EmbedsOnly = SelectedMessage<readonly ["embeds"]>

class HandlerService extends Context.Service<HandlerService, { readonly run: Effect.Effect<void> }>()(
    "HandlerService",
) {}
class ErrorReporter extends Context.Service<ErrorReporter, { readonly report: Effect.Effect<void> }>()(
    "ErrorReporter",
) {}
class ReadinessService extends Context.Service<ReadinessService, { readonly prepare: Effect.Effect<void> }>()(
    "ReadinessService",
) {}
class RouterService extends Context.Service<RouterService, { readonly lookup: Effect.Effect<string> }>()(
    "RouterService",
) {}

class HandlerError extends Data.TaggedError("HandlerError")<{}> {}
class ReportError extends Data.TaggedError("ReportError")<{}> {}
class ReadyError extends Data.TaggedError("ReadyError")<{}> {}
class UnlistedError extends Data.TaggedError("UnlistedError")<{}> {}

export function defaultCommandRouterAttachPartition(client: DefaultClient, selectedClient: DefaultClient<EmbedsOnly>) {
    const router = defaultCommands.create({ prefix: "!" }).register({ name: "ping", execute: () => undefined })
    const inferred = router.attach(client, {
        partition: (message) => {
            const checkMessage: Assert<Equal<typeof message, Message>> = true
            void checkMessage
            return message.author.id
        },
    })
    const annotated = router.attach(client, {
        partition: (message: Message) => message.channelId,
    })

    const selectedRouter = defaultCommands
        .create<EmbedsOnly>({ prefix: "!" })
        .register({ name: "ping", execute: () => undefined })
    const selectedAttach = selectedRouter.attach(selectedClient, {
        partition: (message) => {
            const checkSelected: Assert<Equal<typeof message, EmbedsOnly>> = true
            const embedCount: number = message.embeds.length
            // @ts-expect-error Unselected message fields remain unavailable in default router.attach partition
            void message.attachments
            void [checkSelected, embedCount]
            return message.author.id
        },
    })

    return { inferred, annotated, selectedAttach }
}

export function nativeCommandRouterAttachOptions(client: NativeClient, selectedClient: NativeClient<EmbedsOnly>) {
    const router = nativeCommands
        .create({ prefix: () => RouterService.use((service) => service.lookup) })
        .register({ name: "ping", execute: () => Effect.void })

    const inferredPartition = router.attach(client, {
        partition: (message) => {
            const checkMessage: Assert<Equal<typeof message, Message>> = true
            void checkMessage
            return message.author.id
        },
    })
    const annotatedPartition = router.attach(client, {
        partition: (message: Message) => message.channelId,
    })

    // Separate error and service types on onError and partitionReady compose without explicit type arguments
    const splitHooks = router.attach(client, {
        partition: (message) => message.author.id,
        onError: () =>
            ErrorReporter.use((service) => service.report).pipe(Effect.andThen(Effect.fail(new ReportError()))),
        partitionReady: () =>
            ReadinessService.use((service) => service.prepare).pipe(Effect.andThen(Effect.fail(new ReadyError()))),
    })
    const splitHooksRequires: Assert<
        Equal<Requirements<typeof splitHooks>, RouterService | ErrorReporter | ReadinessService>
    > = true

    const onErrorOnly = router.attach(client, {
        onError: () =>
            ErrorReporter.use((service) => service.report).pipe(Effect.andThen(Effect.fail(new ReportError()))),
    })
    const onErrorOnlyRequires: Assert<Equal<Requirements<typeof onErrorOnly>, RouterService | ErrorReporter>> = true

    const readyOnly = router.attach(client, {
        partition: "guild",
        partitionReady: () =>
            ReadinessService.use((service) => service.prepare).pipe(Effect.andThen(Effect.fail(new ReadyError()))),
    })
    const readyOnlyRequires: Assert<Equal<Requirements<typeof readyOnly>, RouterService | ReadinessService>> = true

    // Two explicit type arguments stay backwards compatible and cover both onError and partitionReady
    const explicitTwo = router.attach<ReportError, ErrorReporter>(client, {
        partition: "guild",
        onError: () =>
            ErrorReporter.use((service) => service.report).pipe(Effect.andThen(Effect.fail(new ReportError()))),
        partitionReady: () =>
            ErrorReporter.use((service) => service.report).pipe(Effect.andThen(Effect.fail(new ReportError()))),
    })
    const explicitTwoRequires: Assert<Equal<Requirements<typeof explicitTwo>, RouterService | ErrorReporter>> = true

    // Four explicit type arguments constrain onError and partitionReady independently
    const explicitFour = router.attach<ReportError, ErrorReporter, ReadyError, ReadinessService>(client, {
        partition: "guild",
        onError: () =>
            ErrorReporter.use((service) => service.report).pipe(Effect.andThen(Effect.fail(new ReportError()))),
        partitionReady: () =>
            ReadinessService.use((service) => service.prepare).pipe(Effect.andThen(Effect.fail(new ReadyError()))),
    })
    const explicitFourRequires: Assert<
        Equal<Requirements<typeof explicitFour>, RouterService | ErrorReporter | ReadinessService>
    > = true

    const explicitBadReadyError = router.attach<ReportError, ErrorReporter, ReadyError, ReadinessService>(client, {
        partition: "guild",
        // @ts-expect-error UnlistedError is not in explicit partitionReady error type E2
        // @effect-diagnostics-next-line missingEffectError:off
        partitionReady: () => Effect.fail(new UnlistedError()),
    })

    const selectedRouter = nativeCommands
        .create<never, never, EmbedsOnly>({ prefix: "!" })
        .register({ name: "ping", execute: () => Effect.void })
    const selectedAttach = selectedRouter.attach(selectedClient, {
        partition: (message) => {
            const checkSelected: Assert<Equal<typeof message, EmbedsOnly>> = true
            const embedCount: number = message.embeds.length
            // @ts-expect-error Unselected message fields remain unavailable in native router.attach partition
            void message.attachments
            void [checkSelected, embedCount]
            return message.author.id
        },
    })

    return {
        inferredPartition,
        annotatedPartition,
        splitHooks,
        splitHooksRequires,
        onErrorOnly,
        onErrorOnlyRequires,
        readyOnly,
        readyOnlyRequires,
        explicitTwo,
        explicitTwoRequires,
        explicitFour,
        explicitFourRequires,
        explicitBadReadyError,
        selectedAttach,
    }
}

export function nativeClientSplitEventHandlerOptions(client: NativeClient) {
    // client.on infers separate error and service types for handler, onError and partitionReady
    const onBoth = client.on(
        "messageCreate",
        () => HandlerService.use((service) => service.run).pipe(Effect.andThen(Effect.fail(new HandlerError()))),
        {
            partition: (message) => message.channelId,
            onError: () =>
                ErrorReporter.use((service) => service.report).pipe(Effect.andThen(Effect.fail(new ReportError()))),
            partitionReady: () =>
                ReadinessService.use((service) => service.prepare).pipe(Effect.andThen(Effect.fail(new ReadyError()))),
        },
    )
    const onBothRequires: Assert<
        Equal<Requirements<typeof onBoth>, HandlerService | ErrorReporter | ReadinessService>
    > = true

    const onErrorOnly = client.on("messageCreate", () => HandlerService.use((service) => service.run), {
        onError: () =>
            ErrorReporter.use((service) => service.report).pipe(Effect.andThen(Effect.fail(new ReportError()))),
    })
    const onErrorOnlyRequires: Assert<Equal<Requirements<typeof onErrorOnly>, HandlerService | ErrorReporter>> = true

    const onReadyOnly = client.on("messageCreate", () => HandlerService.use((service) => service.run), {
        partition: "guild",
        partitionReady: () =>
            ReadinessService.use((service) => service.prepare).pipe(Effect.andThen(Effect.fail(new ReadyError()))),
    })
    const onReadyOnlyRequires: Assert<Equal<Requirements<typeof onReadyOnly>, HandlerService | ReadinessService>> = true

    // Five explicit type arguments remain backwards compatible for shared onError and partitionReady types
    const onExplicitFive = client.on<"messageCreate", HandlerError, HandlerService, ReportError, ErrorReporter>(
        "messageCreate",
        () => HandlerService.use((service) => service.run).pipe(Effect.andThen(Effect.fail(new HandlerError()))),
        {
            partition: "guild",
            onError: () =>
                ErrorReporter.use((service) => service.report).pipe(Effect.andThen(Effect.fail(new ReportError()))),
            partitionReady: () =>
                ErrorReporter.use((service) => service.report).pipe(Effect.andThen(Effect.fail(new ReportError()))),
        },
    )
    const onExplicitFiveRequires: Assert<Equal<Requirements<typeof onExplicitFive>, HandlerService | ErrorReporter>> =
        true

    // Seven explicit type arguments constrain onError and partitionReady independently
    const onExplicitSeven = client.on<
        "messageCreate",
        HandlerError,
        HandlerService,
        ReportError,
        ErrorReporter,
        ReadyError,
        ReadinessService
    >(
        "messageCreate",
        () => HandlerService.use((service) => service.run).pipe(Effect.andThen(Effect.fail(new HandlerError()))),
        {
            partition: "guild",
            onError: () =>
                ErrorReporter.use((service) => service.report).pipe(Effect.andThen(Effect.fail(new ReportError()))),
            partitionReady: () =>
                ReadinessService.use((service) => service.prepare).pipe(Effect.andThen(Effect.fail(new ReadyError()))),
        },
    )
    const onExplicitSevenRequires: Assert<
        Equal<Requirements<typeof onExplicitSeven>, HandlerService | ErrorReporter | ReadinessService>
    > = true

    const onExplicitBadReady = client.on<
        "messageCreate",
        HandlerError,
        HandlerService,
        ReportError,
        ErrorReporter,
        ReadyError,
        ReadinessService
    >("messageCreate", () => HandlerService.use((service) => service.run), {
        partition: "guild",
        // @ts-expect-error UnlistedError is not in explicit partitionReady error type E3
        // @effect-diagnostics-next-line missingEffectError:off
        partitionReady: () => Effect.fail(new UnlistedError()),
    })

    // client.onMany also infers separate error and service types for handler, onError and partitionReady
    const onManyBoth = client.onMany(
        ["messageReactionAdd", "messageReactionRemove"],
        () => HandlerService.use((service) => service.run).pipe(Effect.andThen(Effect.fail(new HandlerError()))),
        {
            partition: ({ payload }) => payload.userId,
            onError: () =>
                ErrorReporter.use((service) => service.report).pipe(Effect.andThen(Effect.fail(new ReportError()))),
            partitionReady: () =>
                ReadinessService.use((service) => service.prepare).pipe(Effect.andThen(Effect.fail(new ReadyError()))),
        },
    )
    const onManyBothRequires: Assert<
        Equal<Requirements<typeof onManyBoth>, HandlerService | ErrorReporter | ReadinessService>
    > = true

    const onManyErrorOnly = client.onMany(
        ["messageReactionAdd", "messageReactionRemove"],
        () => HandlerService.use((service) => service.run),
        {
            onError: () => ErrorReporter.use((service) => service.report),
        },
    )
    const onManyErrorOnlyRequires: Assert<Equal<Requirements<typeof onManyErrorOnly>, HandlerService | ErrorReporter>> =
        true

    const onManyReadyOnly = client.onMany(
        ["messageReactionAdd", "messageReactionRemove"],
        () => HandlerService.use((service) => service.run),
        {
            partition: "guild",
            partitionReady: () => ReadinessService.use((service) => service.prepare),
        },
    )
    const onManyReadyOnlyRequires: Assert<
        Equal<Requirements<typeof onManyReadyOnly>, HandlerService | ReadinessService>
    > = true

    // Standalone EventHandlerOptions annotations keep 2-arg and 3-arg compatibility and accept 5-arg split types
    const sharedOpts: NativeEventHandlerOptions<ReportError, ErrorReporter, Message> = {
        partition: (message) => message.channelId,
        onError: () =>
            ErrorReporter.use((service) => service.report).pipe(Effect.andThen(Effect.fail(new ReportError()))),
        partitionReady: () =>
            ErrorReporter.use((service) => service.report).pipe(Effect.andThen(Effect.fail(new ReportError()))),
    }
    const splitOpts: NativeEventHandlerOptions<ReportError, ErrorReporter, Message, ReadyError, ReadinessService> = {
        partition: (message) => message.channelId,
        onError: () =>
            ErrorReporter.use((service) => service.report).pipe(Effect.andThen(Effect.fail(new ReportError()))),
        partitionReady: () =>
            ReadinessService.use((service) => service.prepare).pipe(Effect.andThen(Effect.fail(new ReadyError()))),
    }
    const fromSharedOpts = client.on("messageCreate", () => Effect.void, sharedOpts)
    const fromSplitOpts = client.on("messageCreate", () => Effect.void, splitOpts)
    const fromSharedOptsRequires: Assert<Equal<Requirements<typeof fromSharedOpts>, ErrorReporter>> = true
    const fromSplitOptsRequires: Assert<Equal<Requirements<typeof fromSplitOpts>, ErrorReporter | ReadinessService>> =
        true

    return {
        onBoth,
        onBothRequires,
        onErrorOnly,
        onErrorOnlyRequires,
        onReadyOnly,
        onReadyOnlyRequires,
        onExplicitFive,
        onExplicitFiveRequires,
        onExplicitSeven,
        onExplicitSevenRequires,
        onExplicitBadReady,
        onManyBoth,
        onManyBothRequires,
        onManyErrorOnly,
        onManyErrorOnlyRequires,
        onManyReadyOnly,
        onManyReadyOnlyRequires,
        fromSharedOpts,
        fromSplitOpts,
        fromSharedOptsRequires,
        fromSplitOptsRequires,
    }
}
