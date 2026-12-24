import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type { ResultAsync } from "neverthrow"
import type {
    CanManageGuardOptions,
    ChannelOnlyOptions,
    GuardCacheOptions,
    GuardCombinatorOptions,
    GuardMessageRefinement,
    GuildMessageRefinement,
    PrefixCommandGuardResult,
    RequireRolesOptions,
} from "#sdk/commands"
import type { PrefixCommandContext, PrefixCommandGuard } from "#sdk/default-commands"
import type { MemberReference } from "#sdk/guilds"
import type { PermissionName } from "#sdk/helpers"
import type { MessageCore } from "#sdk/messages"
import { executeOperation } from "#sdk/internal/binding/execute"
import {
    applicationOwners,
    botSelfIds,
    canManageArgumentName,
    canManageGuardOptions,
    channelIds as validChannelIds,
    channelOnlyOptions,
    combinatorOptions,
    evalAllGuards,
    evalAnyGuards,
    evalCanManage,
    evalChannelOnly,
    evalDmOnly,
    evalGuildOnly,
    evalGuildOwnerOnly,
    evalNotGuard,
    evalOwnerOnly,
    evalRequireBotPermissions,
    evalRequirePermissions,
    evalRequireRoles,
    getClientOwner,
    guardCacheOptions,
    guardDenials,
    guardList,
    ownerIds as validOwnerIds,
    pendingApplicationOwners,
    pendingBotSelfIds,
    permissionNames,
    requiredRoleIds,
    requireRolesOptions,
    singleflightDefault,
    singleGuard,
    type GuardClientAdapter,
} from "#sdk/internal/command-guards"
import { primaryError, throwIfErr } from "#sdk/internal/failures"
import { fetchCanManageBoth } from "#sdk/internal/role-hierarchy-workflow"
import { orThrow } from "./results.js"

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
    return (
        (typeof value === "object" || typeof value === "function") &&
        value !== null &&
        typeof (value as { then?: unknown }).then === "function"
    )
}

function fromResultAsync<A, E>(call: () => ResultAsync<A, E>): Effect.Effect<A, E> {
    return Effect.tryPromise({
        try: async () => orThrow(await call()),
        catch: (error) => error as E,
    })
}

function runDefaultCallback(fn: (context: unknown) => unknown, ctx: unknown): Effect.Effect<unknown, unknown> {
    return Effect.suspend(() => {
        const raw = fn(ctx)
        if (isPromiseLike(raw))
            // @effect-diagnostics-next-line unknownInEffectCatch:off
            return Effect.tryPromise({
                try: () =>
                    Promise.resolve(raw).then((resolved) => {
                        throwIfErr(resolved)
                        return resolved
                    }),
                catch: (error) => error,
            })
        throwIfErr(raw)
        return Effect.succeed(raw)
    })
}

function defaultGuardAdapter<M extends MessageCore>(context: PrefixCommandContext<M>): GuardClientAdapter<never> {
    return {
        getDirectMessage: (channelId) => Effect.sync(() => context.client.directMessages.get(channelId)),
        fetchDirectMessage: (channelId) =>
            fromResultAsync(() => context.client.directMessages.fetch(channelId, { signal: context.signal })),
        getChannel: (channelId) => Effect.sync(() => context.client.channels.get(channelId)),
        fetchChannel: (channelId) =>
            fromResultAsync(() => context.client.channels.fetch(channelId, { signal: context.signal })),
        fetchApplicationOwnerId: () =>
            // @effect-diagnostics-next-line unknownInEffectCatch:off
            Effect.tryPromise({
                try: () =>
                    singleflightDefault(
                        applicationOwners,
                        pendingApplicationOwners,
                        context.client,
                        context.signal,
                        "application.fetch",
                        async (sharedSignal) =>
                            orThrow(await context.client.application.fetch({ signal: sharedSignal })).ownerId,
                    ),
                catch: (error) => error,
            }),
        getSelfUserId: () => Effect.sync(() => context.client.users.getSelf()?.id),
        fetchSelfUserId: () =>
            // @effect-diagnostics-next-line unknownInEffectCatch:off
            Effect.tryPromise({
                try: () =>
                    singleflightDefault(
                        botSelfIds,
                        pendingBotSelfIds,
                        context.client,
                        context.signal,
                        "users.fetchSelf",
                        async (sharedSignal) =>
                            orThrow(await context.client.users.fetchSelf({ signal: sharedSignal })).id,
                    ),
                catch: (error) => error,
            }),
        fetchPermissions: (target, preferCache) =>
            fromResultAsync(() => context.client.permissions.fetch(target, { preferCache, signal: context.signal })),
        getMember: (target) => Effect.sync(() => context.client.members.get(target)),
        fetchMember: (target) =>
            fromResultAsync(() => context.client.members.fetch(target, { signal: context.signal })),
        getGuild: (guildId) => Effect.sync(() => context.client.guilds.get(guildId)),
        fetchGuild: (guildId) =>
            fromResultAsync(() => context.client.guilds.fetch(guildId, { signal: context.signal })),
        fetchCanManage: (target, options) =>
            fromResultAsync(() =>
                context.client.members.fetchCanManage(target, { ...options, signal: context.signal }),
            ),
        fetchCanManageBoth: (target, actorUserId, preferCache) => {
            const owner = getClientOwner(context.client)
            if (owner !== undefined) {
                const effect = fetchCanManageBoth(owner, target, actorUserId, { preferCache })
                const provided = owner.logging ? owner.logging.provide(effect) : effect
                return fromResultAsync(() =>
                    executeOperation(provided, "members.fetchCanManage", { signal: context.signal }),
                )
            }
            // @effect-diagnostics-next-line unknownInEffectCatch:off
            return Effect.tryPromise({
                try: async () => {
                    const controller = new AbortController()
                    const onAbort = () => controller.abort()
                    if (context.signal.aborted) controller.abort()
                    else context.signal.addEventListener("abort", onAbort, { once: true })
                    let failed = false
                    let firstError: unknown
                    const fail = <E>(error: E): E => {
                        if (!failed) {
                            failed = true
                            firstError = error
                            controller.abort()
                        }
                        return error
                    }
                    try {
                        const [actorRead, botRead] = await Promise.all([
                            context.client.members
                                .fetchCanManage(target, {
                                    actorUserId,
                                    preferCache,
                                    signal: controller.signal,
                                })
                                .mapErr(fail),
                            context.client.members
                                .fetchCanManage(target, {
                                    preferCache,
                                    signal: controller.signal,
                                })
                                .mapErr(fail),
                        ])
                        if (failed) throw firstError
                        return { actorCanManage: orThrow(actorRead), botCanManage: orThrow(botRead) }
                    } finally {
                        context.signal.removeEventListener("abort", onAbort)
                    }
                },
                catch: (error) => error,
            })
        },
        runGuard: runDefaultCallback,
        runResolver: runDefaultCallback,
        isAborted: () => Boolean(context.signal?.aborted),
    }
}

function runDefaultGuard(
    effect: Effect.Effect<PrefixCommandGuardResult, unknown>,
): PrefixCommandGuardResult | Promise<PrefixCommandGuardResult> {
    const fiber = Effect.runFork(effect)
    const exit = fiber.pollUnsafe()
    if (exit !== undefined) {
        if (Exit.isSuccess(exit)) return exit.value
        throw primaryError(exit.cause)
    }
    return new Promise<PrefixCommandGuardResult>((resolve, reject) => {
        fiber.addObserver((finalExit) => {
            if (Exit.isSuccess(finalExit)) resolve(finalExit.value)
            else reject(primaryError(finalExit.cause))
        })
    })
}

/**
 * Built-in command guard compatible with any message selection `M` and carrying optional type-level message narrowing `Narrow`
 *
 * @category Commands
 */
export interface BuiltInCommandGuard<Narrow = unknown> {
    <M extends MessageCore>(
        context: PrefixCommandContext<M>,
    ): PrefixCommandGuardResult | PromiseLike<PrefixCommandGuardResult>
    /** Type-only marker naming message properties guaranteed when this guard allows execution */
    readonly __message?: Narrow
}

/**
 * Post-parse command guard returned by `guards.canManage` that checks community role hierarchy against a parsed `member` argument named `K`
 *
 * @category Commands
 */
export type CanManageGuard<K extends string = string> = <M extends MessageCore>(
    context: PrefixCommandContext<M> & {
        /** Converted command arguments containing the target member reference under key `K` */
        readonly values: Readonly<Record<K, MemberReference | undefined>>
    },
) => Promise<PrefixCommandGuardResult>

/**
 * Built-in command guards for the most common access rules. Pass one or a list as a command's `guard`.
 * Each denial carries a short reason that `onReject: "reply"` sends to the user.
 * Invalid guard settings throw ConfigurationError when the guard is created
 *
 * @example
 * ```ts
 * import { guards, runBot } from "@neontechspace/fluxerly"
 *
 * export function moderationBot(token: string | undefined) {
 *     return runBot({
 *         token,
 *         commands: {
 *             prefix: "!",
 *             commands: {
 *                 purge: {
 *                     guard: [guards.guildOnly(), guards.requirePermissions(["ManageMessages"])],
 *                     execute: ({ reply }) => reply("Purging"),
 *                 },
 *             },
 *         },
 *     })
 * }
 * ```
 *
 * @category Commands
 */
export interface Guards {
    /**
     * Allow the command only for a message that carries its community's guildId, and deny every other message without a
     * request. Fluxer's gateway supplies the guildId with every community message, so a message without one is denied even
     * when its channel belongs to a community.
     * Narrows `context.message.guildId` to `string` in `afterParse`, `cooldown.key` and `execute`
     */
    guildOnly(): BuiltInCommandGuard<GuildMessageRefinement>
    /**
     * Allow the command only in a confirmed one-to-one or group conversation, and deny every other message.
     * A message with a guildId is denied without a request. For a message without one, the guard checks the
     * direct-message cache, then the channel cache, and otherwise reads the channel once with directMessages.fetch,
     * which also fills an enabled direct-message cache. Enable `cache.directMessages` to avoid a read for each
     * invocation in the same conversation.
     * A private conversation allows the command. A cached community channel, or a read that Fluxer answers with anything
     * other than a private conversation, denies it. Any other read failure, such as a network failure, timeout or
     * rejection, leaves the channel unconfirmed and fails the command, which is reported with the command name
     */
    dmOnly(): BuiltInCommandGuard
    /**
     * Allow the command only for the owner of the bot's application, as Fluxer reports it.
     * The first invocation reads the owner's user ID with application.fetch, and the guard keeps it for the rest of the
     * client's lifetime, so later invocations decide without a request and an ownership transfer applies to a new client.
     * Concurrent invocations share the in-flight read instead of issuing duplicate requests.
     * A failed read, such as a network failure, timeout or rejection, keeps nothing and fails the command, which is
     * reported with the command name, and the next invocation reads again
     */
    ownerOnly(): BuiltInCommandGuard
    /**
     * Allow the command only for the given decimal user IDs, such as the bot owner's.
     * An undefined argument, such as an unset environment variable, throws ConfigurationError rather than falling back
     * to the application owner
     */
    ownerOnly(ownerIds: string | readonly string[]): BuiltInCommandGuard
    /**
     * Allow the command only when the invoking member has every named permission in the message's channel, and deny it in
     * direct messages. The guard decides with permissions.fetch, using enabled caches first by default
     * (`options.preferCache`, default true): It reads the community, member, roles and channel from enabled caches first
     * and fetches only what is missing, at most once each per invocation, then applies permissions.calculate. Pass
     * `{ preferCache: false }` to fetch fresh permission inputs remotely on every invocation. The reads share one
     * deadline, rest.defaultTimeoutMs, and only fetches count toward it.
     * Cached observations reflect the last applied gateway events, so a permission change that Fluxer has made but the
     * gateway has not yet delivered is not seen. Where a stale grant matters, pass `{ preferCache: false }` or check
     * again with permissions.fetch before acting.
     * A cached channel without its overwrite list is read again instead of being treated as having no overwrites.
     * In a thread, the guard also reads the thread's parent channel the same way, cache first when `preferCache` is true,
     * and decides as Fluxer does: From the parent channel's permissions, with SendMessages granted exactly when
     * SendMessagesInThreads is.
     * It does not check whether the member can see a private thread or whether the thread is archived or locked.
     * Fluxer sends a channel's permission overwrite list, empty when there are none. When Fluxer sent the channel
     * without its permission overwrite list, its permissions cannot be confirmed, so the guard denies the command
     * rather than guessing.
     * Every other failed read fails the command, which is reported with the command name.
     * The decision does not guarantee that Fluxer allows a later action. A timed-out member keeps its permission bits,
     * but Fluxer blocks sending, editing and publishing own messages, reacting, uploading, typing, changing the own
     * nickname, writing in threads and joining voice, so check members.timeoutState as well.
     * The denial names each missing permission by Fluxer's label, such as Manage community.
     * Narrows `context.message.guildId` to `string` in `afterParse`, `cooldown.key` and `execute`
     */
    requirePermissions(
        names: readonly PermissionName[],
        options?: GuardCacheOptions,
    ): BuiltInCommandGuard<GuildMessageRefinement>
    /**
     * Allow the command only when the bot itself has every named permission in the message's channel, and deny it in
     * direct messages. The bot's account ID comes from users.getSelf when READY supplied it, otherwise users.fetchSelf
     * once per client, and a failed fetch is never kept. The guard then decides with permissions.fetch, using enabled
     * caches first by default (`options.preferCache`, default true) and fetching only missing resources under one
     * deadline, rest.defaultTimeoutMs.
     * In a thread, the guard evaluates the parent channel's permissions with SendMessages following
     * SendMessagesInThreads, matching Fluxer. When Fluxer sent a non-thread channel without its permission overwrite
     * list, the guard denies the command rather than guessing.
     * Every other failed read fails the command, which is reported with the command name.
     * The denial names each permission the bot is missing by Fluxer's label, such as Manage messages.
     * Narrows `context.message.guildId` to `string` in `afterParse`, `cooldown.key` and `execute`
     */
    requireBotPermissions(
        names: readonly PermissionName[],
        options?: GuardCacheOptions,
    ): BuiltInCommandGuard<GuildMessageRefinement>
    /**
     * Allow the command only when the invoking member holds required community roles, and deny it in direct messages.
     * Pass one or more positive decimal role IDs in an array, or a resolver function returning role IDs per invocation.
     * When a resolver returns an empty array, the guard denies cleanly without fetching the member.
     * By default (`options.mode: "any"`), holding at least one listed role allows the command. Set `options.mode: "all"`
     * to require every listed role.
     * By default (`options.preferCache: true`), the guard checks the enabled member cache with members.get first and
     * falls back to members.fetch when absent. Set `options.preferCache: false` to fetch the member remotely on every
     * invocation. A failed member fetch fails the command, which is reported with the command name.
     * Narrows `context.message.guildId` to `string` in `afterParse`, `cooldown.key` and `execute`
     */
    requireRoles(roleIds: readonly string[], options?: RequireRolesOptions): BuiltInCommandGuard<GuildMessageRefinement>
    /**
     * Allow the command only when the invoking member holds community roles resolved per invocation, and deny it in
     * direct messages.
     * Returning an empty array denies cleanly without fetching the member.
     * Narrows `context.message.guildId` to `string` in `afterParse`, `cooldown.key` and `execute`
     */
    requireRoles<C extends PrefixCommandContext<MessageCore> = PrefixCommandContext<MessageCore>>(
        roleIds: (
            context: C & {
                /** Incoming community message narrowed so `guildId` is present */
                readonly message: C["message"] & GuildMessageRefinement
            },
        ) => readonly string[] | PromiseLike<readonly string[]>,
        options?: RequireRolesOptions,
    ): ((context: C) => PrefixCommandGuardResult | PromiseLike<PrefixCommandGuardResult>) & {
        /** Type-only marker naming message properties guaranteed when this guard allows execution */
        readonly __message?: GuildMessageRefinement
    }
    /**
     * Allow the command only when the invoking user is the community's owner (`guild.ownerId === message.author.id`),
     * and deny it in direct messages.
     * By default (`options.preferCache: true`), the guard checks the enabled community cache with guilds.get first and
     * falls back to guilds.fetch when absent. Set `options.preferCache: false` to fetch the community remotely on every
     * invocation. A failed community fetch fails the command, which is reported with the command name.
     * Narrows `context.message.guildId` to `string` in `afterParse`, `cooldown.key` and `execute`
     */
    guildOwnerOnly(options?: GuardCacheOptions): BuiltInCommandGuard<GuildMessageRefinement>
    /**
     * Allow the command in `afterParse` only when the role hierarchy permits managing the parsed `member` argument named `argumentName`.
     * By default (`checkActor: true`, `checkBot: true`), both the invoking member and the bot must outrank the target member, checked under one shared read set using `preferCache` (default true).
     * Set `checkActor: false` or `checkBot: false` to skip one of the checks. At least one check must stay enabled.
     * Allows a target that Fluxer reports as no member of the community, as Fluxer compares ranks only between members, so
     * `members.ban` also reaches someone who left. Kicks, timeouts and role changes then fail with `UNKNOWN_MEMBER`.
     * The guard reads that target once more on its own, and the invoking member too when `checkActor` is true, who must still be a member.
     * Denies in direct messages, allows when an optional `member` argument is omitted, and reports any other failed fetch with the command name.
     * Invalid argument names or options throw ConfigurationError when the guard is created
     */
    canManage<const K extends string>(argumentName: K, options?: CanManageGuardOptions): CanManageGuard<K>
    /**
     * Allow the command only in allowed positive decimal channel IDs (static or resolved per invocation), or in threads
     * whose parent channel is listed when `options.includeThreads` is true.
     * Returning an empty array from a resolver denies cleanly without fetching the channel.
     * Invalid or empty static channel IDs throw ConfigurationError when the guard is created
     */
    channelOnly(channelIds: string | readonly string[], options?: ChannelOnlyOptions): BuiltInCommandGuard
    /**
     * Allow the command only in channel IDs resolved per invocation, or in threads whose parent channel is listed when
     * `options.includeThreads` is true.
     * Returning an empty array denies cleanly without fetching the channel
     */
    channelOnly<C extends PrefixCommandContext<MessageCore> = PrefixCommandContext<MessageCore>>(
        channelIds: (context: C) => string | readonly string[] | PromiseLike<string | readonly string[]>,
        options?: ChannelOnlyOptions,
    ): ((context: C) => PrefixCommandGuardResult | PromiseLike<PrefixCommandGuardResult>) & {
        /** Type-only marker matching BuiltInCommandGuard shape so mixed guard tuples preserve narrowing */
        readonly __message?: never
    }
    /**
     * Allow the command only when every listed guard allows it, stopping at the first denial.
     * Intersects message narrowings across all listed guards.
     * Empty or non-function entries throw ConfigurationError when the guard is created
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    all<const T extends readonly [BuiltInCommandGuard<any>, ...BuiltInCommandGuard<any>[]]>(
        list: T,
    ): BuiltInCommandGuard<GuardMessageRefinement<T>>
    /**
     * Allow the command only when every listed guard allows it, stopping at the first denial.
     * Intersects message narrowings across all listed guards.
     * Empty or non-function entries throw ConfigurationError when the guard is created
     */
    all<M extends MessageCore, const T extends readonly [PrefixCommandGuard<M>, ...PrefixCommandGuard<M>[]]>(
        list: T,
    ): PrefixCommandGuard<M, GuardMessageRefinement<T>>
    /**
     * Allow the command when at least one listed guard allows it, stopping at the first allow.
     * Narrows the message type only when every listed guard provides that narrowing.
     * Pass `options.deny` to supply a custom denial message when every guard denies.
     * Empty or non-function entries throw ConfigurationError when the guard is created
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    any<const T extends readonly [BuiltInCommandGuard<any>, ...BuiltInCommandGuard<any>[]]>(
        list: T,
        options?: GuardCombinatorOptions,
    ): BuiltInCommandGuard<GuardMessageRefinement<T[number]>>
    /**
     * Allow the command when at least one listed guard allows it, stopping at the first allow.
     * Narrows the message type only when every listed guard provides that narrowing.
     * Pass `options.deny` to supply a custom denial message when every guard denies.
     * Empty or non-function entries throw ConfigurationError when the guard is created
     */
    any<M extends MessageCore, const T extends readonly [PrefixCommandGuard<M>, ...PrefixCommandGuard<M>[]]>(
        list: T,
        options?: GuardCombinatorOptions,
    ): PrefixCommandGuard<M, GuardMessageRefinement<T[number]>>
    /**
     * Invert a guard: Allow when the inner guard denies, and deny when it allows.
     * Pass `options.deny` to supply denial text when the inner guard allows.
     * Invalid arguments throw ConfigurationError when the guard is created
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    not(guard: BuiltInCommandGuard<any>, options?: GuardCombinatorOptions): BuiltInCommandGuard
    /**
     * Invert a guard: Allow when the inner guard denies, and deny when it allows.
     * Pass `options.deny` to supply denial text when the inner guard allows.
     * Invalid arguments throw ConfigurationError when the guard is created
     */
    not<M extends MessageCore>(guard: PrefixCommandGuard<M>, options?: GuardCombinatorOptions): PrefixCommandGuard<M>
}

/**
 * Built-in command guards, namely guildOnly, dmOnly, ownerOnly, guildOwnerOnly, channelOnly, requirePermissions,
 * requireBotPermissions, requireRoles, canManage, all, any and not
 *
 * @category Commands
 */
export const guards: Guards = Object.freeze({
    guildOnly:
        (): BuiltInCommandGuard<GuildMessageRefinement> =>
        ({ message }) =>
            evalGuildOnly(message),
    dmOnly: (): BuiltInCommandGuard => (context) =>
        runDefaultGuard(evalDmOnly(context.message, defaultGuardAdapter(context))),
    ownerOnly: (...ownerIds: [] | [string | readonly string[]]): BuiltInCommandGuard => {
        const denied = { deny: guardDenials.ownerOnly }
        if (ownerIds.length === 0)
            return (context) => runDefaultGuard(evalOwnerOnly(context.message, undefined, defaultGuardAdapter(context)))
        const owners = validOwnerIds(ownerIds[0])
        return ({ message }) => owners.has(message.author.id) || denied
    },
    requirePermissions: (
        names: readonly PermissionName[],
        options?: GuardCacheOptions,
    ): BuiltInCommandGuard<GuildMessageRefinement> => {
        const required = permissionNames(names)
        const { preferCache } = guardCacheOptions(options, "requirePermissions")
        return (context) =>
            runDefaultGuard(
                evalRequirePermissions(context.message, required, preferCache, defaultGuardAdapter(context)),
            )
    },
    requireBotPermissions: (
        names: readonly PermissionName[],
        options?: GuardCacheOptions,
    ): BuiltInCommandGuard<GuildMessageRefinement> => {
        const required = permissionNames(names, "requireBotPermissions")
        const { preferCache } = guardCacheOptions(options, "requireBotPermissions")
        return (context) =>
            runDefaultGuard(
                evalRequireBotPermissions(context.message, required, preferCache, defaultGuardAdapter(context)),
            )
    },
    requireRoles: ((
        roleIds: readonly string[] | ((context: unknown) => unknown),
        options?: RequireRolesOptions,
    ): BuiltInCommandGuard<GuildMessageRefinement> => {
        const source = typeof roleIds === "function" ? roleIds : requiredRoleIds(roleIds)
        const { mode, preferCache } = requireRolesOptions(options)
        return (context) =>
            runDefaultGuard(
                evalRequireRoles(context, context.message, source, mode, preferCache, defaultGuardAdapter(context)),
            )
    }) as Guards["requireRoles"],
    guildOwnerOnly: (options?: GuardCacheOptions): BuiltInCommandGuard<GuildMessageRefinement> => {
        const { preferCache } = guardCacheOptions(options, "guildOwnerOnly")
        return (context) =>
            runDefaultGuard(evalGuildOwnerOnly(context.message, preferCache, defaultGuardAdapter(context)))
    },
    canManage: <const K extends string>(argumentName: K, options?: CanManageGuardOptions): CanManageGuard<K> => {
        const name = canManageArgumentName(argumentName)
        const { checkBot, checkActor, preferCache } = canManageGuardOptions(options)
        return async (context) =>
            await runDefaultGuard(
                evalCanManage(
                    context,
                    context.message,
                    name,
                    checkBot,
                    checkActor,
                    preferCache,
                    defaultGuardAdapter(context),
                ),
            )
    },
    channelOnly: ((
        channelIds: string | readonly string[] | ((context: unknown) => unknown),
        options?: ChannelOnlyOptions,
    ): BuiltInCommandGuard => {
        const source = typeof channelIds === "function" ? channelIds : validChannelIds(channelIds)
        const { includeThreads, preferCache } = channelOnlyOptions(options)
        const denied = { deny: guardDenials.channelOnly }
        if (typeof source !== "function" && !includeThreads)
            return ({ message }) => source.has(message.channelId) || denied
        return (context) =>
            runDefaultGuard(
                evalChannelOnly(
                    context,
                    context.message,
                    source,
                    includeThreads,
                    preferCache,
                    defaultGuardAdapter(context),
                ),
            )
    }) as Guards["channelOnly"],
    all: ((list: unknown): BuiltInCommandGuard => {
        const checks = guardList<(context: unknown) => unknown>(list, "all")
        return (context) => runDefaultGuard(evalAllGuards(checks, context, defaultGuardAdapter(context)))
    }) as Guards["all"],
    any: ((list: unknown, options?: GuardCombinatorOptions): BuiltInCommandGuard => {
        const checks = guardList<(context: unknown) => unknown>(list, "any")
        const { deny } = combinatorOptions(options, "any")
        return (context) => runDefaultGuard(evalAnyGuards(checks, deny, context, defaultGuardAdapter(context)))
    }) as Guards["any"],
    not: ((guard: unknown, options?: GuardCombinatorOptions): BuiltInCommandGuard => {
        const check = singleGuard<(context: unknown) => unknown>(guard)
        const { deny } = combinatorOptions(options, "not")
        const denied: PrefixCommandGuardResult = deny === undefined ? false : { deny }
        return (context) => runDefaultGuard(evalNotGuard(check, denied, context, defaultGuardAdapter(context)))
    }) as Guards["not"],
})
