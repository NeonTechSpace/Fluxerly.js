// Compile-only check, run by the test typecheck (under both strict exactOptionalPropertyTypes and starter settings):
// client.onMany narrows entry.payload from entry.event, passes typed entries to partition, rejects empty arrays,
// preserves selected MessageFields and propagates Effect service requirements
import { Context, Data, Effect, type Scope } from "effect"
import type {
    Client,
    EventContext,
    EventEntry,
    Message,
    MessageReaction,
    SelectedMessage,
    TypingStart,
} from "../../src/index.js"
import type { Client as NativeClient } from "../../src/effect.js"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Assert<T extends true> = T
type Requirements<T> = T extends Effect.Effect<unknown, unknown, infer R> ? Exclude<R, Scope.Scope> : never
type EmbedsOnly = SelectedMessage<readonly ["embeds"]>

class RolesService extends Context.Service<RolesService, { readonly sync: (userId: string) => Effect.Effect<void> }>()(
    "RolesService",
) {}
class ReadinessService extends Context.Service<
    ReadinessService,
    { readonly prepare: (key: string) => Effect.Effect<void> }
>()("ReadinessService") {}

export function defaultOnManyTypes(client: Client, selectedClient: Client<EmbedsOnly>) {
    const reactions = client.onMany(
        ["messageReactionAdd", "messageReactionRemove"],
        (entry, signal, context) => {
            const checkEntry: Assert<
                Equal<typeof entry, EventEntry<"messageReactionAdd" | "messageReactionRemove", Message>>
            > = true
            const checkSignal: AbortSignal = signal
            const checkContext: EventContext<"messageReactionAdd" | "messageReactionRemove", Message> = context
            void [checkEntry, checkSignal, checkContext]
            if (entry.event === "messageReactionAdd") {
                const reaction: Assert<Equal<typeof entry.payload, MessageReaction>> = true
                return reaction
            }
            const removed: Assert<Equal<typeof entry.payload, MessageReaction>> = true
            return removed
        },
        {
            partition: ({ payload }) => payload.userId,
        },
    )

    // Mixed event types narrow cleanly on entry.event, preserving selected message fields
    const mixed = selectedClient.onMany(
        ["messageCreate", "messageReactionAdd"],
        ({ event, payload }) => {
            if (event === "messageCreate") {
                const embeds: number = payload.embeds.length
                // @ts-expect-error Unselected message fields remain unavailable on messageCreate payloads
                void payload.attachments
                return embeds
            }
            const userId: string = payload.userId
            return userId
        },
        {
            partition: (entry) => (entry.event === "messageCreate" ? entry.payload.author.id : entry.payload.userId),
        },
    )

    // @ts-expect-error Empty event array is rejected at compile time
    client.onMany([], () => undefined)
    // @ts-expect-error Unknown event name is rejected at compile time
    client.onMany(["messageReactionAdd", "notAnEvent"], () => undefined)

    return { reactions, mixed }
}

class SyncError extends Data.TaggedError("SyncError")<{}> {}
class UnlistedError extends Data.TaggedError("UnlistedError")<{}> {}

export function nativeOnManyTypes(client: NativeClient, selectedClient: NativeClient<EmbedsOnly>) {
    const reactions = client.onMany(
        ["messageReactionAdd", "messageReactionRemove"],
        ({ event, payload }) => {
            if (event === "messageReactionAdd") {
                const reaction: Assert<Equal<typeof payload, MessageReaction>> = true
                void reaction
            }
            return RolesService.use((roles) => roles.sync(payload.userId))
        },
        {
            partition: ({ payload }) => payload.userId,
            partitionReady: (key) => ReadinessService.use((readiness) => readiness.prepare(key)),
        },
    )
    const required: Assert<Equal<Requirements<typeof reactions>, RolesService | ReadinessService>> = true

    const mixed = selectedClient.onMany(["messageCreate", "messageReactionAdd"], ({ event, payload }) => {
        if (event === "messageCreate") {
            const embeds: number = payload.embeds.length
            // @ts-expect-error Unselected message fields remain unavailable in native onMany
            void payload.attachments
            return Effect.succeed(embeds)
        }
        return Effect.succeed(payload.userId)
    })

    // Explicit type arguments place K first, keeping event narrowing exact instead of widening to all EventName
    const explicit = client.onMany<"messageCreate" | "messageUpdate", SyncError, RolesService>(
        ["messageCreate", "messageUpdate"],
        ({ event, payload }) => {
            const narrowedEvent: Assert<Equal<typeof event, "messageCreate" | "messageUpdate">> = true
            const narrowedPayload: Assert<Equal<typeof payload, Message>> = true
            void [narrowedEvent, narrowedPayload]
            return RolesService.use((roles) => roles.sync(payload.author.id)).pipe(
                Effect.andThen(Effect.fail(new SyncError())),
            )
        },
    )
    const explicitRequires: Assert<Equal<Requirements<typeof explicit>, RolesService>> = true
    const explicitBadEvent = client.onMany<"messageCreate" | "messageUpdate", SyncError, RolesService>(
        // @ts-expect-error typingStart is not in the explicit K event union
        ["messageCreate", "typingStart"],
        () => Effect.fail(new SyncError()),
    )
    const explicitBadError = client.onMany<"messageCreate", SyncError, RolesService>(
        ["messageCreate"],
        // @ts-expect-error UnlistedError is not in the explicit E error type
        // @effect-diagnostics-next-line missingEffectError:off
        () => Effect.fail(new UnlistedError()),
    )

    // @ts-expect-error Empty event array is rejected at compile time
    const empty = client.onMany([], () => Effect.void)

    // Effect client.on places K first (matching onMany and default client.on) while preserving full automatic inference
    const inferredOn = client.on(
        "messageCreate",
        (message) => {
            const checkMessage: Assert<Equal<typeof message, Message>> = true
            void checkMessage
            return RolesService.use((roles) => roles.sync(message.author.id))
        },
        {
            partition: (message) => message.channelId,
            partitionReady: (key) => ReadinessService.use((readiness) => readiness.prepare(key)),
        },
    )
    const inferredOnRequires: Assert<Equal<Requirements<typeof inferredOn>, RolesService | ReadinessService>> = true

    const selectedOn = selectedClient.on("messageCreate", (message) => {
        const embeds: number = message.embeds.length
        // @ts-expect-error Unselected message fields remain unavailable in native on
        void message.attachments
        return Effect.succeed(embeds)
    })

    const explicitOn = client.on<"typingStart", SyncError, RolesService>("typingStart", (typing) => {
        const checkTyping: Assert<Equal<typeof typing, TypingStart>> = true
        void checkTyping
        return RolesService.use((roles) => roles.sync(typing.userId)).pipe(Effect.andThen(Effect.fail(new SyncError())))
    })
    const explicitOnRequires: Assert<Equal<Requirements<typeof explicitOn>, RolesService>> = true
    const explicitOnBadEvent = client.on<"typingStart", SyncError, RolesService>(
        // @ts-expect-error messageCreate does not match explicit K = "typingStart"
        "messageCreate",
        () => Effect.fail(new SyncError()),
    )
    const explicitOnBadError = client.on<"typingStart", SyncError, RolesService>(
        "typingStart",
        // @ts-expect-error UnlistedError is not in the explicit E error type
        // @effect-diagnostics-next-line missingEffectError:off
        () => Effect.fail(new UnlistedError()),
    )

    return {
        reactions,
        required,
        mixed,
        explicit,
        explicitRequires,
        explicitBadEvent,
        explicitBadError,
        empty,
        inferredOn,
        inferredOnRequires,
        selectedOn,
        explicitOn,
        explicitOnRequires,
        explicitOnBadEvent,
        explicitOnBadError,
    }
}
