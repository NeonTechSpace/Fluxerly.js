// Compile-only check, run by the test typecheck: Both clients fit the reaction controllers without casts, and the Effect
// controllers keep the failures and services of every callback, even when the callbacks need different ones
import { Context, Data, Effect, type Scope } from "effect"
import type { Client } from "../../src/index.js"
import type { Client as NativeClient } from "../../src/effect.js"
import {
    createReactionActionBar,
    createReactionActionBarEffect,
    createReactionRadio,
    createReactionRadioEffect,
    type ReactionControllerEffectHandle,
    type ReactionDeselectReason,
} from "../../src/panels.js"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Assert<T extends true> = T
type Failure<T> = T extends Effect.Effect<unknown, infer E, infer _R> ? E : never
type Services<T> = T extends Effect.Effect<unknown, unknown, infer R> ? R : never

class Database extends Context.Service<Database, { readonly save: Effect.Effect<void, SaveError> }>()("Database") {}
class Metrics extends Context.Service<Metrics, { readonly count: Effect.Effect<void> }>()("Metrics") {}
class Tickets extends Context.Service<Tickets, { readonly open: Effect.Effect<string, TicketError> }>()("Tickets") {}
class SaveError extends Data.TaggedError("SaveError")<{ readonly reason: string }> {}
class TicketError extends Data.TaggedError("TicketError")<{ readonly ticket: number }> {}
class GuardError extends Data.TaggedError("GuardError")<{ readonly userId: string }> {}

export function defaultControllers(client: Client) {
    const radio = createReactionRadio({
        client,
        options: ["1️⃣", "2️⃣"],
        onDeselect: (_reaction, selection, reason) => {
            const check: Assert<Equal<typeof reason, ReactionDeselectReason>> = true
            void [check, selection.value]
        },
    })
    return [
        radio.attach(client),
        createReactionActionBar({ client, actions: { "🔄": () => undefined } }).attach(client),
    ]
}

/** A radio's methods are event handlers themselves, which receive the event context that way */
export function ownHandlers(client: Client, native: NativeClient) {
    const radio = createReactionRadio({ client, options: ["1️⃣", "2️⃣"] })
    const nativeRadio = createReactionRadioEffect({ client: native, options: ["1️⃣", "2️⃣"] })
    client.on("messageReactionAdd", (reaction, signal, context) => radio.handle(reaction, signal, context))
    return [
        client.on("messageReactionAdd", radio.handle),
        client.on("messageReactionAddMany", radio.handleBatch),
        client.on("messageReactionRemove", radio.handleRemove),
        native.on("messageReactionAdd", nativeRadio.handle),
        native.on("messageReactionAddMany", nativeRadio.handleBatch),
        native.on("messageReactionRemove", nativeRadio.handleRemove),
    ]
}

export function nativeRadio(client: NativeClient) {
    const radio = createReactionRadioEffect({
        client,
        options: ["1️⃣", "2️⃣"],
        canSelect: (reaction) =>
            reaction.userId === "1" ? Effect.succeed(true) : Effect.fail(new GuardError({ userId: reaction.userId })),
        onSelect: () => Database.use((database) => database.save),
        onDeselect: () => Metrics.use((metrics) => metrics.count),
        onRemoveError: (error) => Effect.logError(error.message),
    })
    const handled = radio.handle({ id: "1", channelId: "2", userId: "3", emoji: { name: "1️⃣" } })
    const attached = radio.attach(client)
    const checks: [
        Assert<Equal<Failure<typeof handled>, GuardError | SaveError>>,
        Assert<Equal<Services<typeof handled>, Database | Metrics>>,
        Assert<Equal<Failure<typeof attached>, never>>,
        Assert<Equal<Services<typeof attached>, Database | Metrics | Scope.Scope>>,
        Assert<Equal<Effect.Success<typeof attached>, ReactionControllerEffectHandle>>,
    ] = [true, true, true, true, true]
    return checks
}

export function nativeBar(client: NativeClient) {
    const record = createReactionActionBarEffect({
        client,
        actions: {
            "🎫": () => Tickets.use((tickets) => tickets.open),
            "💾": (reaction) =>
                Database.use((database) => database.save).pipe(Effect.annotateLogs("user", reaction.userId)),
        },
    })
    const list = createReactionActionBarEffect({
        client,
        actions: [
            { emoji: "🎫", run: () => Tickets.use((tickets) => tickets.open) },
            { emoji: "💾", run: () => Metrics.use((metrics) => metrics.count) },
        ],
        onRemoveError: () => Database.use((database) => database.save),
    })
    const recorded = record.handle({ id: "1", channelId: "2", userId: "3", emoji: { name: "🎫" } })
    const listed = list.attach()
    const removeError = Effect.map(recorded, (outcome) => {
        // The client's own error type, not unknown, reaches the outcome
        if (outcome.removeError?._tag === "MessageOperationError") return outcome.removeError.outcome
        return undefined
    })
    const checks: [
        Assert<Equal<Failure<typeof recorded>, TicketError | SaveError>>,
        Assert<Equal<Services<typeof recorded>, Tickets | Database>>,
        Assert<Equal<Services<typeof listed>, Tickets | Metrics | Database | Scope.Scope>>,
    ] = [true, true, true]
    return [checks, removeError]
}

/** Callbacks that need nothing leave the controller without requirements */
export function plainRadio(client: NativeClient) {
    const attached = createReactionRadioEffect({ client, options: ["1️⃣", "2️⃣"] }).attach()
    const check: Assert<Equal<Services<typeof attached>, Scope.Scope>> = true
    return check
}
