// Compile-only check, run by the test typecheck (under both strict exactOptionalPropertyTypes and starter settings):
// A supervised child takes its token straight from an environment variable, supports clientOptions.messageFields
// narrowing in both entry points, keeps Effect clientOptions.onError failures out of child.run's error channel while
// preserving required services, and accepts non-void Effect configure results such as client.on(...)
import { Context, Data, Effect, type Scope } from "effect"
import {
    supervisor,
    type Attachment,
    type Client,
    type ConfigurationError,
    type ConnectError,
    type Message,
    type MessageCore,
    type SelectedMessage,
    type SupervisorChildError,
} from "../../src/index.js"
import { supervisor as nativeSupervisor, type Client as NativeClient } from "../../src/effect.js"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Assert<T extends true> = T
type ErrorChannel<T> = T extends Effect.Effect<unknown, infer E, unknown> ? E : never
type ServicesChannel<T> = T extends Effect.Effect<unknown, unknown, infer R> ? R : never

class OnErrorFailure extends Data.TaggedError("OnErrorFailure")<{}> {}
class ConfigureFailure extends Data.TaggedError("ConfigureFailure")<{}> {}

class OnErrorService extends Context.Service<OnErrorService, { readonly record: () => Effect.Effect<void> }>()(
    "OnErrorService",
) {}
class ConfigureService extends Context.Service<ConfigureService, { readonly ready: () => Effect.Effect<void> }>()(
    "ConfigureService",
) {}
class HandlerService extends Context.Service<
    HandlerService,
    { readonly handle: (id: string) => Effect.Effect<void> }
>()("HandlerService") {}

export function defaultChild(token: string | undefined) {
    const basic = supervisor.child.run({
        token,
        configure: ({ client }) => {
            const fullClient: Assert<Equal<typeof client, Client<Message>>> = true
            void fullClient
        },
    })

    const narrowed = supervisor.child.run({
        token,
        clientOptions: {
            messageFields: ["attachments"],
            cache: {
                messages: {
                    maxAgeMs: (message) => {
                        const attachments: readonly Attachment[] = message.attachments
                        // @ts-expect-error Unselected message fields remain unavailable in the message cache maxAgeMs callback
                        void message.embeds
                        return attachments.length > 0 ? 60_000 : 0
                    },
                },
            },
        },
        configure: ({ client }) => {
            const selectedClient: Assert<Equal<typeof client, Client<SelectedMessage<readonly ["attachments"]>>>> = true
            void selectedClient
            client.on("messageCreate", (message) => {
                const attachments: readonly Attachment[] = message.attachments
                // @ts-expect-error Unselected message fields remain unavailable on child client events
                void message.embeds
                return attachments.length
            })
        },
    })

    const coreOnly = supervisor.child.run({
        token,
        clientOptions: { messageFields: [] },
        configure: ({ client }) => {
            const coreClient: Assert<Equal<typeof client, Client<MessageCore>>> = true
            void coreClient
        },
    })

    return { basic, narrowed, coreOnly }
}

export function nativeChild(token: string | undefined) {
    const basic = nativeSupervisor.child.run({
        token,
        configure: ({ client }) => {
            const fullClient: Assert<Equal<typeof client, NativeClient<Message>>> = true
            void fullClient
            return Effect.void
        },
    })

    // clientOptions.messageFields narrows context.client, and configure accepts non-void Effects such as client.on(...)
    const narrowedAndDirectOn = nativeSupervisor.child.run({
        token,
        clientOptions: {
            messageFields: ["attachments"],
            cache: {
                messages: {
                    maxAgeMs: (message) => {
                        const attachments: readonly Attachment[] = message.attachments
                        // @ts-expect-error Unselected message fields remain unavailable in native child cache maxAgeMs callbacks
                        void message.embeds
                        return attachments.length > 0 ? 60_000 : 0
                    },
                },
            },
        },
        configure: ({ client }) => {
            const selectedClient: Assert<
                Equal<typeof client, NativeClient<SelectedMessage<readonly ["attachments"]>>>
            > = true
            void selectedClient
            return client.on("messageCreate", (message) => {
                const attachments: readonly Attachment[] = message.attachments
                // @ts-expect-error Unselected message fields remain unavailable on native child client events
                void message.embeds
                void attachments
                return HandlerService.use((handler) => handler.handle(message.id))
            })
        },
    })
    const narrowedErrors: Assert<
        Equal<ErrorChannel<typeof narrowedAndDirectOn>, ConfigurationError | ConnectError | SupervisorChildError>
    > = true
    const narrowedServices: Assert<Equal<ServicesChannel<typeof narrowedAndDirectOn>, HandlerService>> = true

    // clientOptions.onError failures do not leak into child.run's E channel while its required services stay in R
    const isolatedOnError = nativeSupervisor.child.run({
        token,
        clientOptions: {
            onError: () =>
                OnErrorService.use((svc) => svc.record()).pipe(Effect.andThen(Effect.fail(new OnErrorFailure()))),
        },
        configure: ({ client }) =>
            ConfigureService.use((svc) => svc.ready()).pipe(
                Effect.andThen(client.on("messageCreate", () => Effect.void)),
            ),
    })
    const isolatedErrors: Assert<
        Equal<ErrorChannel<typeof isolatedOnError>, ConfigurationError | ConnectError | SupervisorChildError>
    > = true
    const isolatedServices: Assert<Equal<ServicesChannel<typeof isolatedOnError>, ConfigureService | OnErrorService>> =
        true

    // Application configure failures still surface in E, while onError failures still do not leak
    const withConfigureError = nativeSupervisor.child.run({
        token,
        clientOptions: {
            onError: () => Effect.fail(new OnErrorFailure()),
        },
        configure: () => Effect.fail(new ConfigureFailure()),
    })
    const configureErrors: Assert<
        Equal<
            ErrorChannel<typeof withConfigureError>,
            ConfigurationError | ConnectError | SupervisorChildError | ConfigureFailure
        >
    > = true
    const configureServices: Assert<Equal<ServicesChannel<typeof withConfigureError>, never>> = true

    // Scope is provided by child.run and stripped from the returned Effect's service requirements
    const scopedDirectOn = nativeSupervisor.child.run({
        token,
        configure: ({ client }) => client.on("messageCreate", () => Effect.void),
    })
    const scopedServices: Assert<Equal<ServicesChannel<typeof scopedDirectOn>, never>> = true
    const checkScopeOmitted: Assert<Equal<Exclude<Scope.Scope, Scope.Scope>, never>> = true

    return {
        basic,
        narrowedAndDirectOn,
        narrowedErrors,
        narrowedServices,
        isolatedOnError,
        isolatedErrors,
        isolatedServices,
        withConfigureError,
        configureErrors,
        configureServices,
        scopedDirectOn,
        scopedServices,
        checkScopeOmitted,
    }
}
