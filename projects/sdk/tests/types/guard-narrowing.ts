// Compile-only check, run by the test typecheck (under both strict exactOptionalPropertyTypes and starter settings):
// Built-in community guards narrow message.guildId to string in afterParse, cooldown.key and execute across register,
// registerMany, defineBot, runBot and createTestBot in both entry points, while unguarded or non-community commands keep
// string | undefined. Post-parse guards receive converted values, guards.canManage validates the member argument name,
// and Effect afterParse guards propagate service requirements and obey explicit service/error bounds
import { Context, Data, Effect, type Scope } from "effect"
import {
    commands,
    defineBot,
    guards,
    runBot,
    type Client,
    type GuardMessageRefinement,
    type GuildMessageRefinement,
    type MemberReference,
    type PrefixCommandGuard,
    type SelectedMessage,
} from "../../src/index.js"
import { createTestBot } from "../../src/testing.js"
import {
    commands as nativeCommands,
    defineBot as nativeDefineBot,
    guards as nativeGuards,
    runBot as nativeRunBot,
    type Client as NativeClient,
    type PrefixCommandGuard as NativePrefixCommandGuard,
    type PrefixCommandRouter as NativePrefixCommandRouter,
} from "../../src/effect.js"
import { createTestBot as nativeCreateTestBot } from "../../src/effect-testing.js"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Assert<T extends true> = T
type Requirements<T> = T extends Effect.Effect<unknown, unknown, infer R> ? Exclude<R, Scope.Scope> : never
type RouterServices<T> = T extends NativePrefixCommandRouter<infer R, any> ? R : never
type EmbedsOnly = SelectedMessage<readonly ["embeds"]>

class ModerationPolicy extends Context.Service<
    ModerationPolicy,
    { readonly allowed: (userId: string) => Effect.Effect<boolean> }
>()("ModerationPolicy") {}
class AuditLog extends Context.Service<AuditLog, { readonly write: Effect.Effect<void> }>()("AuditLog") {}
class PolicyError extends Data.TaggedError("PolicyError")<{}> {}
class ActionError extends Data.TaggedError("ActionError")<{}> {}

export function defaultGuardNarrowing(dynamicGuards: readonly PrefixCommandGuard[], maybe = false) {
    // Direct GuardMessageRefinement checks for optional tuple forms
    const optionalOnly: Assert<
        Equal<GuardMessageRefinement<readonly [ReturnType<typeof guards.guildOnly>?]>, unknown>
    > = true
    const optionalTrailing: Assert<
        Equal<GuardMessageRefinement<readonly [() => boolean, ReturnType<typeof guards.guildOnly>?]>, unknown>
    > = true
    const requiredBeforeOptional: Assert<
        Equal<
            GuardMessageRefinement<
                readonly [ReturnType<typeof guards.guildOnly>, ReturnType<typeof guards.requirePermissions>?]
            >,
            GuildMessageRefinement
        >
    > = true
    const optionalNativeOnly: Assert<
        Equal<GuardMessageRefinement<readonly [ReturnType<typeof nativeGuards.guildOnly>?]>, unknown>
    > = true
    void [optionalOnly, optionalTrailing, requiredBeforeOptional, optionalNativeOnly]
    const router = commands
        .create({ prefix: "!" })
        .register({
            name: "unguarded",
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string | undefined>> = true
                return guildId
            },
        })
        .register({
            name: "dm",
            guard: guards.dmOnly(),
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string | undefined>> = true
                return guildId
            },
        })
        .register({
            name: "owner",
            guard: guards.ownerOnly("1"),
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string | undefined>> = true
                return guildId
            },
        })
        .register({
            name: "guildOnly",
            guard: guards.guildOnly(),
            arguments: { target: { type: "member" } },
            afterParse: ({ message, values }) => {
                const guildId: Assert<Equal<typeof message.guildId, string>> = true
                const member: Assert<Equal<typeof values.target, MemberReference>> = true
                void [guildId, member]
                return true
            },
            cooldown: {
                durationMs: 1_000,
                key: ({ message }) => {
                    const guildId: Assert<Equal<typeof message.guildId, string>> = true
                    void guildId
                    return message.guildId
                },
            },
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string>> = true
                return guildId
            },
        })
        .register({
            name: "perms",
            guard: guards.requirePermissions(["KickMembers"], { preferCache: false }),
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string>> = true
                return guildId
            },
        })
        .register({
            name: "botPerms",
            guard: guards.requireBotPermissions(["KickMembers"]),
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string>> = true
                return guildId
            },
        })
        .register({
            name: "roles",
            guard: guards.requireRoles(["10"]),
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string>> = true
                return guildId
            },
        })
        .register({
            name: "guildOwner",
            guard: guards.guildOwnerOnly(),
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string>> = true
                return guildId
            },
        })
        .register({
            name: "tupleFirst",
            guard: [guards.guildOnly(), () => true],
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string>> = true
                return guildId
            },
        })
        .register({
            name: "tupleSecond",
            guard: [() => true, guards.requireRoles(["10"])],
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string>> = true
                return guildId
            },
        })
        .register({
            name: "dynamicArray",
            guard: dynamicGuards,
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string | undefined>> = true
                return guildId
            },
        })
        .register({
            name: "mixedGuardUnion",
            guard: maybe ? guards.guildOnly() : guards.dmOnly(),
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string | undefined>> = true
                return guildId
            },
        })
        .register({
            name: "conditionalTuple",
            guard: maybe ? [guards.guildOnly()] : [],
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string | undefined>> = true
                return guildId
            },
        })
        .register({
            name: "mixedGuardInsideTuple",
            guard: [maybe ? guards.guildOnly() : guards.dmOnly()],
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string | undefined>> = true
                return guildId
            },
        })
        .register({
            name: "mixedCallbackInsideTuple",
            guard: [maybe ? guards.guildOnly() : () => true],
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string | undefined>> = true
                return guildId
            },
        })
        .register({
            name: "mixedThenGuaranteedTuple",
            guard: [maybe ? guards.guildOnly() : guards.dmOnly(), guards.requireRoles(["10"])],
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string>> = true
                return guildId
            },
        })
        .register({
            name: "tupleWithInlineCallback",
            guard: [guards.guildOnly(), ({ message }) => message.content.length > 0],
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string>> = true
                return guildId
            },
        })
        .register({
            name: "kick",
            guard: [guards.guildOnly(), guards.requirePermissions(["KickMembers"])],
            arguments: { member: { type: "member" }, optional: { type: "member", optional: true } },
            afterParse: [
                guards.canManage("member"),
                guards.canManage("optional", { checkBot: false }),
                ({ message, values }) => {
                    const guildId: Assert<Equal<typeof message.guildId, string>> = true
                    const member: Assert<Equal<typeof values.member, MemberReference>> = true
                    void [guildId, member]
                    return true
                },
            ],
            execute: ({ message, values }) => {
                const guildId: Assert<Equal<typeof message.guildId, string>> = true
                const member: Assert<Equal<typeof values.member, MemberReference>> = true
                return [guildId, member]
            },
        })
        .registerMany({
            plain: {
                execute: ({ message }) => {
                    const guildId: Assert<Equal<typeof message.guildId, string | undefined>> = true
                    return guildId
                },
            },
            mod: {
                guard: [guards.guildOnly(), guards.requirePermissions(["BanMembers"])],
                arguments: { target: { type: "member" } },
                afterParse: guards.canManage("target"),
                execute: ({ message, values }) => {
                    const guildId: Assert<Equal<typeof message.guildId, string>> = true
                    const target: Assert<Equal<typeof values.target, MemberReference>> = true
                    return [guildId, target]
                },
            },
        })

    // Misspelled or non-member argument names are rejected at compile time
    router.register({
        name: "badName",
        arguments: { target: { type: "member" } },
        // @ts-expect-error "member" is not declared in arguments
        afterParse: guards.canManage("member"),
        execute: () => undefined,
    })
    router.register({
        name: "nonMember",
        arguments: { target: { type: "text" } },
        // @ts-expect-error "target" converts to string, not MemberReference
        afterParse: guards.canManage("target"),
        execute: () => undefined,
    })

    // Selected-message routers keep selected fields and Client<EmbedsOnly> while narrowing guildId
    const selected = commands.create<EmbedsOnly>({ prefix: "!" }).register({
        name: "embeds",
        guard: guards.guildOnly(),
        execute: ({ client, message }) => {
            const attached: Client<EmbedsOnly> = client
            const guildId: Assert<Equal<typeof message.guildId, string>> = true
            const embedsCount: number = message.embeds.length
            // @ts-expect-error Selected message fields remain enforced after narrowing
            void message.attachments
            return [attached, guildId, embedsCount]
        },
    })

    // defineBot preserves guard narrowing and works seamlessly when spread into runBot and createTestBot
    const bot = defineBot({
        commands: {
            prefix: "!",
            commands: {
                ticket: {
                    guard: guards.guildOnly(),
                    execute: ({ message }) => {
                        const guildId: Assert<Equal<typeof message.guildId, string>> = true
                        return guildId
                    },
                },
                kick: {
                    guard: [guards.guildOnly(), guards.requirePermissions(["KickMembers"])],
                    arguments: { member: { type: "member" } },
                    afterParse: guards.canManage("member"),
                    execute: ({ message, values }) => {
                        const guildId: Assert<Equal<typeof message.guildId, string>> = true
                        return `${guildId}:${values.member.userId}`
                    },
                },
                ping: {
                    execute: ({ message }) => {
                        const guildId: Assert<Equal<typeof message.guildId, string | undefined>> = true
                        return guildId
                    },
                },
            },
        },
    })
    const started = runBot({ token: undefined, ...bot })
    const tested = createTestBot({ ...bot })
    return { router, selected, started, tested }
}

export function nativeGuardNarrowing(dynamicGuards: readonly NativePrefixCommandGuard[], maybe = false) {
    const router = nativeCommands
        .create({ prefix: "!" })
        .register({
            name: "unguarded",
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string | undefined>> = true
                return Effect.succeed(guildId)
            },
        })
        .register({
            name: "kick",
            guard: [nativeGuards.guildOnly(), nativeGuards.requirePermissions(["KickMembers"], { preferCache: false })],
            arguments: { member: { type: "member" } },
            afterParse: [
                nativeGuards.canManage("member"),
                ({ message, values }) => {
                    const guildId: Assert<Equal<typeof message.guildId, string>> = true
                    void guildId
                    return ModerationPolicy.use((policy) => policy.allowed(values.member.userId))
                },
            ],
            cooldown: {
                durationMs: 1_000,
                key: ({ message }) => {
                    const guildId: Assert<Equal<typeof message.guildId, string>> = true
                    void guildId
                    return message.guildId
                },
            },
            execute: ({ message, values }) => {
                const guildId: Assert<Equal<typeof message.guildId, string>> = true
                void [guildId, values.member]
                return AuditLog.use((audit) => audit.write)
            },
        })
        .register({
            name: "guildOwner",
            guard: nativeGuards.guildOwnerOnly(),
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string>> = true
                return Effect.succeed(guildId)
            },
        })
        .register({
            name: "botPerms",
            guard: nativeGuards.requireBotPermissions(["ManageMessages"]),
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string>> = true
                return Effect.succeed(guildId)
            },
        })
        .register({
            name: "roles",
            guard: nativeGuards.requireRoles(["10"]),
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string>> = true
                return Effect.succeed(guildId)
            },
        })
        .register({
            name: "dynamicArray",
            guard: dynamicGuards,
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string | undefined>> = true
                return Effect.succeed(guildId)
            },
        })
        .register({
            name: "mixedGuardInsideTuple",
            guard: [maybe ? nativeGuards.guildOnly() : nativeGuards.dmOnly()],
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string | undefined>> = true
                return Effect.succeed(guildId)
            },
        })
        .register({
            name: "mixedThenGuaranteedTuple",
            guard: [maybe ? nativeGuards.guildOnly() : nativeGuards.dmOnly(), nativeGuards.requireRoles(["10"])],
            execute: ({ message }) => {
                const guildId: Assert<Equal<typeof message.guildId, string>> = true
                return Effect.succeed(guildId)
            },
        })

    const routerServices: Assert<Equal<RouterServices<typeof router>, ModerationPolicy | AuditLog>> = true
    void routerServices

    // Explicit E and R bounds cover afterParse as well
    nativeCommands.create({ prefix: "!" }).register<ActionError, AuditLog>({
        name: "bounded",
        // @ts-expect-error ModerationPolicy is not in the explicit services
        // @effect-diagnostics-next-line missingEffectContext:off
        afterParse: () => ModerationPolicy.use((policy) => policy.allowed("1")),
        execute: () => AuditLog.use((audit) => audit.write).pipe(Effect.andThen(Effect.fail(new ActionError()))),
    })
    nativeCommands.create({ prefix: "!" }).register<ActionError, never>({
        name: "boundedError",
        // @ts-expect-error PolicyError is not in the explicit errors
        // @effect-diagnostics-next-line missingEffectError:off
        afterParse: () => Effect.fail(new PolicyError()),
        execute: () => Effect.fail(new ActionError()),
    })

    // Selected-message native router preserves selected fields and NativeClient<EmbedsOnly>
    const selected = nativeCommands.create<never, never, EmbedsOnly>({ prefix: "!" }).register({
        name: "embeds",
        guard: nativeGuards.guildOnly(),
        execute: ({ client, message }) => {
            const attached: NativeClient<EmbedsOnly> = client
            const guildId: Assert<Equal<typeof message.guildId, string>> = true
            const embedsCount: number = message.embeds.length
            // @ts-expect-error Selected message fields remain enforced after narrowing
            void message.attachments
            return Effect.succeed([attached, guildId, embedsCount])
        },
    })

    // defineBot, runBot and createTestBot preserve guard narrowing and propagate afterParse services
    const bot = nativeDefineBot({
        commands: {
            prefix: "!",
            commands: {
                ticket: {
                    guard: nativeGuards.guildOnly(),
                    execute: ({ message }) => {
                        const guildId: Assert<Equal<typeof message.guildId, string>> = true
                        return Effect.succeed(guildId)
                    },
                },
                kick: {
                    guard: [nativeGuards.guildOnly(), nativeGuards.requirePermissions(["KickMembers"])],
                    arguments: { member: { type: "member" } },
                    afterParse: [
                        nativeGuards.canManage("member"),
                        ({ message, values }) => {
                            const guildId: Assert<Equal<typeof message.guildId, string>> = true
                            void guildId
                            return ModerationPolicy.use((policy) => policy.allowed(values.member.userId))
                        },
                    ],
                    execute: ({ message, values }) => {
                        const guildId: Assert<Equal<typeof message.guildId, string>> = true
                        void [guildId, values.member]
                        return AuditLog.use((audit) => audit.write)
                    },
                },
                ping: {
                    execute: ({ message }) => {
                        const guildId: Assert<Equal<typeof message.guildId, string | undefined>> = true
                        return Effect.succeed(guildId)
                    },
                },
            },
        },
    })
    const started = nativeRunBot({ token: undefined, ...bot })
    const tested = nativeCreateTestBot({ ...bot })
    const startedRequires: Assert<Equal<Requirements<typeof started>, ModerationPolicy | AuditLog>> = true
    const testedRequires: Assert<Equal<Requirements<typeof tested>, ModerationPolicy | AuditLog>> = true
    return { router, selected, started, tested, startedRequires, testedRequires }
}
