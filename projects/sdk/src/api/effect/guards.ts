import * as Effect from "effect/Effect"
import type { PrefixCommandContext, PrefixCommandGuard } from "#sdk/native-commands"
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
import { ConfigurationError } from "#sdk/errors"
import type { PermissionName } from "#sdk/helpers"
import type { MessageCore } from "#sdk/messages"
import type { ChannelOperationFailure } from "#sdk/channels"
import type { GuildOperationFailure, MemberReference } from "#sdk/guilds"
import type { UserOperationFailure } from "#sdk/users"
import type { BotApplicationOperationFailure } from "#sdk/application"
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
    guardList,
    ownerIds as validOwnerIds,
    pendingNativeApplicationOwners,
    pendingNativeBotSelfIds,
    permissionNames,
    requiredRoleIds,
    requireRolesOptions,
    singleflightEffect,
    singleGuard,
    type GuardClientAdapter,
} from "#sdk/internal/command-guards"
import { fetchCanManageBoth } from "#sdk/internal/role-hierarchy-workflow"

/**
 * Extract the expected error type from an Effect-API command guard function
 *
 * @category Commands
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type NativeGuardError<G> = G extends (...args: never[]) => Effect.Effect<PrefixCommandGuardResult, infer E, any>
    ? E
    : never
/**
 * Extract the required Effect services from an Effect-API command guard function
 *
 * @category Commands
 */
export type NativeGuardServices<G> = G extends (
    ...args: never[]
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
) => Effect.Effect<PrefixCommandGuardResult, any, infer R>
    ? R
    : never

function runNativeGuard(
    guard: (context: unknown) => unknown,
    context: unknown,
): Effect.Effect<PrefixCommandGuardResult, unknown, unknown> {
    return Effect.suspend(() => {
        const result: unknown = guard(context)
        return Effect.isEffect(result)
            ? (result as Effect.Effect<PrefixCommandGuardResult, unknown, unknown>)
            : Effect.fail(new ConfigurationError("command", "A command guard must return an Effect"))
    })
}

function runNativeResolver(
    resolver: (context: unknown) => unknown,
    context: unknown,
): Effect.Effect<unknown, unknown, unknown> {
    return Effect.suspend(() => {
        const result: unknown = resolver(context)
        return Effect.isEffect(result) ? result : Effect.succeed(result)
    })
}

function nativeGuardAdapter<M extends MessageCore>(context: PrefixCommandContext<M>): GuardClientAdapter {
    return {
        getDirectMessage: (channelId) => context.client.directMessages.get(channelId),
        fetchDirectMessage: (channelId) => context.client.directMessages.fetch(channelId),
        getChannel: (channelId) => context.client.channels.get(channelId),
        fetchChannel: (channelId) => context.client.channels.fetch(channelId),
        fetchApplicationOwnerId: () =>
            singleflightEffect(applicationOwners, pendingNativeApplicationOwners, context.client, () =>
                Effect.map(context.client.application.fetch(), ({ ownerId }) => ownerId),
            ),
        getSelfUserId: () => Effect.map(context.client.users.getSelf(), (user) => user?.id),
        fetchSelfUserId: () =>
            singleflightEffect(botSelfIds, pendingNativeBotSelfIds, context.client, () =>
                Effect.map(context.client.users.fetchSelf(), ({ id }) => id),
            ),
        fetchPermissions: (target, preferCache) => context.client.permissions.fetch(target, { preferCache }),
        getMember: (target) => context.client.members.get(target),
        fetchMember: (target) => context.client.members.fetch(target),
        getGuild: (guildId) => context.client.guilds.get(guildId),
        fetchGuild: (guildId) => context.client.guilds.fetch(guildId),
        fetchCanManage: (target, options) => context.client.members.fetchCanManage(target, options),
        fetchCanManageBoth: (target, actorUserId, preferCache) => {
            const owner = getClientOwner(context.client)
            if (owner !== undefined) return fetchCanManageBoth(owner, target, actorUserId, { preferCache })
            return Effect.all(
                [
                    context.client.members.fetchCanManage(target, { actorUserId, preferCache }),
                    context.client.members.fetchCanManage(target, { preferCache }),
                ],
                { concurrency: 2 },
            ).pipe(Effect.map(([actorCanManage, botCanManage]) => ({ actorCanManage, botCanManage })))
        },
        runGuard: runNativeGuard,
        runResolver: runNativeResolver,
    }
}

/**
 * Built-in native command guard compatible with any message selection `M` and carrying optional type-level message narrowing `Narrow`
 *
 * @category Commands
 */
export interface BuiltInCommandGuard<E = never, R = never, Narrow = unknown> {
    <M extends MessageCore>(context: PrefixCommandContext<M>): Effect.Effect<PrefixCommandGuardResult, E, R>
    /** Type-only marker naming message properties guaranteed when this guard allows execution */
    readonly __message?: Narrow
}

/**
 * Post-parse native command guard returned by `guards.canManage` that checks community role hierarchy against a parsed `member` argument named `K`
 *
 * @category Commands
 */
export type CanManageGuard<K extends string = string> = <M extends MessageCore>(
    context: PrefixCommandContext<M> & {
        /** Converted command arguments containing the target member reference under key `K` */
        readonly values: Readonly<Record<K, MemberReference | undefined>>
    },
) => Effect.Effect<PrefixCommandGuardResult, GuildOperationFailure>

/**
 * Built-in native command guards for the most common access rules. Pass one or a list as a command's `guard`.
 * Each denial carries a short reason that `onReject: "reply"` sends to the user.
 * Invalid guard settings throw ConfigurationError when the guard is created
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
    guildOnly(): BuiltInCommandGuard<never, never, GuildMessageRefinement>
    /**
     * Allow the command only in a confirmed one-to-one or group conversation, and deny every other message.
     * A message with a guildId is denied without a request. For a message without one, the guard checks the
     * direct-message cache, then the channel cache, and otherwise reads the channel once with directMessages.fetch,
     * which also fills an enabled direct-message cache. Enable `cache.directMessages` to avoid a read for each
     * invocation in the same conversation.
     * A private conversation allows the command. A cached community channel, or a read that Fluxer answers with anything
     * other than a private conversation, denies it. Any other read failure, such as a network failure, timeout or
     * rejection, leaves the channel unconfirmed and fails the guard's Effect with that UserOperationFailure, which is
     * reported with the command name
     */
    dmOnly(): BuiltInCommandGuard<UserOperationFailure>
    /**
     * Allow the command only for the owner of the bot's application, as Fluxer reports it.
     * The first invocation reads the owner's user ID with application.fetch, and the guard keeps it for the rest of the
     * client's lifetime, so later invocations decide without a request and an ownership transfer applies to a new client.
     * Concurrent invocations share the in-flight read instead of issuing duplicate requests.
     * A failed read, such as a network failure, timeout or rejection, keeps nothing and fails the guard's Effect with
     * that BotApplicationOperationFailure, which is reported with the command name, and the next invocation reads again
     */
    ownerOnly(): BuiltInCommandGuard<BotApplicationOperationFailure>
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
    ): BuiltInCommandGuard<GuildOperationFailure | ChannelOperationFailure, never, GuildMessageRefinement>
    /**
     * Allow the command only when the bot itself has every named permission in the message's channel, and deny it in
     * direct messages. The bot's account ID comes from users.getSelf when READY supplied it, otherwise users.fetchSelf
     * once per client, and a failed fetch is never kept. The guard then decides with permissions.fetch, using enabled
     * caches first by default (`options.preferCache`, default true) and fetching only missing resources under one
     * deadline, rest.defaultTimeoutMs.
     * In a thread, the guard evaluates the parent channel's permissions with SendMessages following
     * SendMessagesInThreads, matching Fluxer. When Fluxer sent a non-thread channel without its permission overwrite
     * list, the guard denies the command rather than guessing.
     * Every other failed read fails the guard's Effect, which is reported with the command name.
     * The denial names each permission the bot is missing by Fluxer's label, such as Manage messages.
     * Narrows `context.message.guildId` to `string` in `afterParse`, `cooldown.key` and `execute`
     */
    requireBotPermissions(
        names: readonly PermissionName[],
        options?: GuardCacheOptions,
    ): BuiltInCommandGuard<
        GuildOperationFailure | ChannelOperationFailure | UserOperationFailure,
        never,
        GuildMessageRefinement
    >
    /**
     * Allow the command only when the invoking member holds required community roles, and deny it in direct messages.
     * Pass one or more positive decimal role IDs in an array, or a resolver function returning role IDs per invocation.
     * Returning an empty array from a resolver denies cleanly without fetching the member.
     * By default (`options.mode: "any"`), holding at least one listed role allows the command. Set `options.mode: "all"`
     * to require every listed role.
     * By default (`options.preferCache: true`), the guard checks the enabled member cache with members.get first and
     * falls back to members.fetch when absent. Set `options.preferCache: false` to fetch the member remotely on every
     * invocation. A failed member fetch fails the guard's Effect with GuildOperationFailure, which is reported with the
     * command name.
     * Narrows `context.message.guildId` to `string` in `afterParse`, `cooldown.key` and `execute`
     */
    requireRoles(
        roleIds: readonly string[],
        options?: RequireRolesOptions,
    ): BuiltInCommandGuard<GuildOperationFailure, never, GuildMessageRefinement>
    /**
     * Allow the command only when the invoking member holds community roles resolved per invocation, and deny it in
     * direct messages.
     * Returning an empty array denies cleanly without fetching the member.
     * Narrows `context.message.guildId` to `string` in `afterParse`, `cooldown.key` and `execute`
     */
    requireRoles<E = never, R = never, C extends PrefixCommandContext<MessageCore> = PrefixCommandContext<MessageCore>>(
        roleIds: (
            context: C & {
                /** Incoming community message narrowed so `guildId` is present */
                readonly message: C["message"] & GuildMessageRefinement
            },
        ) => readonly string[] | Effect.Effect<readonly string[], E, R>,
        options?: RequireRolesOptions,
    ): ((context: C) => Effect.Effect<PrefixCommandGuardResult, GuildOperationFailure | E, R>) & {
        /** Type-only marker naming message properties guaranteed when this guard allows execution */
        readonly __message?: GuildMessageRefinement
    }
    /**
     * Allow the command only when the invoking user is the community's owner (`guild.ownerId === message.author.id`),
     * and deny it in direct messages.
     * By default (`options.preferCache: true`), the guard checks the enabled community cache with guilds.get first and
     * falls back to guilds.fetch when absent. Set `options.preferCache: false` to fetch the community remotely on every
     * invocation. A failed community fetch fails the guard's Effect with GuildOperationFailure, which is reported with
     * the command name.
     * Narrows `context.message.guildId` to `string` in `afterParse`, `cooldown.key` and `execute`
     */
    guildOwnerOnly(
        options?: GuardCacheOptions,
    ): BuiltInCommandGuard<GuildOperationFailure, never, GuildMessageRefinement>
    /**
     * Allow the command in `afterParse` only when the role hierarchy permits managing the parsed `member` argument named `argumentName`.
     * By default (`checkActor: true`, `checkBot: true`), both the invoking member and the bot must outrank the target member, checked under one shared read set using `preferCache` (default true).
     * Set `checkActor: false` or `checkBot: false` to skip one of the checks. At least one check must stay enabled.
     * Allows a target that Fluxer reports as no member of the community, as Fluxer compares ranks only between members, so
     * `members.ban` also reaches someone who left. Kicks, timeouts and role changes then fail with `UNKNOWN_MEMBER`.
     * The guard reads that target once more on its own, and the invoking member too when `checkActor` is true, who must still be a member.
     * Denies in direct messages, allows when an optional `member` argument is omitted, and fails the guard's Effect with GuildOperationFailure when any other fetch fails, which is reported with the command name.
     * Invalid argument names or options throw ConfigurationError when the guard is created
     */
    canManage<const K extends string>(argumentName: K, options?: CanManageGuardOptions): CanManageGuard<K>
    /**
     * Allow the command only in one of the given positive decimal channel IDs without checking thread parent channels.
     * Invalid or empty channel IDs throw ConfigurationError when the guard is created
     */
    channelOnly(
        channelIds: string | readonly string[],
        options?: Omit<ChannelOnlyOptions, "includeThreads"> & {
            /** Match only the listed channel IDs directly without checking thread parent channels */
            readonly includeThreads?: false
        },
    ): BuiltInCommandGuard
    /**
     * Allow the command only in one of the given positive decimal channel IDs, or in threads whose parent channel is
     * listed when `options.includeThreads` is true.
     * Invalid or empty channel IDs throw ConfigurationError when the guard is created
     */
    channelOnly(
        channelIds: string | readonly string[],
        options?: ChannelOnlyOptions,
    ): BuiltInCommandGuard<ChannelOperationFailure>
    /**
     * Allow the command only in channel IDs resolved per invocation without checking thread parent channels.
     * Returning an empty array denies cleanly
     */
    channelOnly<E = never, R = never, C extends PrefixCommandContext<MessageCore> = PrefixCommandContext<MessageCore>>(
        channelIds: (context: C) => string | readonly string[] | Effect.Effect<string | readonly string[], E, R>,
        options?: Omit<ChannelOnlyOptions, "includeThreads"> & {
            /** Match only resolved channel IDs directly without checking thread parent channels */
            readonly includeThreads?: false
        },
    ): ((context: C) => Effect.Effect<PrefixCommandGuardResult, E, R>) & {
        /** Type-only marker matching BuiltInCommandGuard shape so mixed guard tuples preserve narrowing */
        readonly __message?: never
    }
    /**
     * Allow the command only in channel IDs resolved per invocation, or in threads whose parent channel is listed when
     * `options.includeThreads` is true.
     * Returning an empty array denies cleanly without fetching the channel
     */
    channelOnly<E = never, R = never, C extends PrefixCommandContext<MessageCore> = PrefixCommandContext<MessageCore>>(
        channelIds: (context: C) => string | readonly string[] | Effect.Effect<string | readonly string[], E, R>,
        options?: ChannelOnlyOptions,
    ): ((context: C) => Effect.Effect<PrefixCommandGuardResult, ChannelOperationFailure | E, R>) & {
        /** Type-only marker matching BuiltInCommandGuard shape so mixed guard tuples preserve narrowing */
        readonly __message?: never
    }
    /**
     * Allow the command only when every listed guard allows it, stopping at the first denial.
     * Combines error and service unions and intersects message narrowings across all listed guards.
     * Empty or non-function entries throw ConfigurationError when the guard is created
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    all<const T extends readonly [BuiltInCommandGuard<any, any, any>, ...BuiltInCommandGuard<any, any, any>[]]>(
        list: T,
    ): BuiltInCommandGuard<NativeGuardError<T[number]>, NativeGuardServices<T[number]>, GuardMessageRefinement<T>>
    /**
     * Allow the command only when every listed guard allows it, stopping at the first denial.
     * Combines error and service unions and intersects message narrowings across all listed guards.
     * Empty or non-function entries throw ConfigurationError when the guard is created
     */
    all<
        M extends MessageCore,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const T extends readonly [PrefixCommandGuard<any, any, M, any>, ...PrefixCommandGuard<any, any, M, any>[]],
    >(
        list: T,
    ): PrefixCommandGuard<NativeGuardError<T[number]>, NativeGuardServices<T[number]>, M, GuardMessageRefinement<T>>
    /**
     * Allow the command when at least one listed guard allows it, stopping at the first allow.
     * Combines error and service unions and narrows the message type only when every listed guard provides that narrowing.
     * Pass `options.deny` to supply a custom denial message when every guard denies.
     * Empty or non-function entries throw ConfigurationError when the guard is created
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    any<const T extends readonly [BuiltInCommandGuard<any, any, any>, ...BuiltInCommandGuard<any, any, any>[]]>(
        list: T,
        options?: GuardCombinatorOptions,
    ): BuiltInCommandGuard<
        NativeGuardError<T[number]>,
        NativeGuardServices<T[number]>,
        GuardMessageRefinement<T[number]>
    >
    /**
     * Allow the command when at least one listed guard allows it, stopping at the first allow.
     * Combines error and service unions and narrows the message type only when every listed guard provides that narrowing.
     * Pass `options.deny` to supply a custom denial message when every guard denies.
     * Empty or non-function entries throw ConfigurationError when the guard is created
     */
    any<
        M extends MessageCore,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const T extends readonly [PrefixCommandGuard<any, any, M, any>, ...PrefixCommandGuard<any, any, M, any>[]],
    >(
        list: T,
        options?: GuardCombinatorOptions,
    ): PrefixCommandGuard<
        NativeGuardError<T[number]>,
        NativeGuardServices<T[number]>,
        M,
        GuardMessageRefinement<T[number]>
    >
    /**
     * Invert a guard: Allow when the inner guard denies, and deny when it allows.
     * Pass `options.deny` to supply denial text when the inner guard allows.
     * Invalid arguments throw ConfigurationError when the guard is created
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    not<E, R>(guard: BuiltInCommandGuard<E, R, any>, options?: GuardCombinatorOptions): BuiltInCommandGuard<E, R>
    /**
     * Invert a guard: Allow when the inner guard denies, and deny when it allows.
     * Pass `options.deny` to supply denial text when the inner guard allows.
     * Invalid arguments throw ConfigurationError when the guard is created
     */
    not<E, R, M extends MessageCore>(
        guard: PrefixCommandGuard<E, R, M, unknown>,
        options?: GuardCombinatorOptions,
    ): PrefixCommandGuard<E, R, M>
}

/**
 * Built-in native command guards, namely guildOnly, dmOnly, ownerOnly, guildOwnerOnly, channelOnly, requirePermissions,
 * requireBotPermissions, requireRoles, canManage, all, any and not
 *
 * @example
 * ```ts
 * import { guards, runBot } from "@neontechspace/fluxerly/effect"
 *
 * export const moderationBot = (token: string | undefined) =>
 *     runBot({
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
 * ```
 *
 * @category Commands
 */
export const guards: Guards = Object.freeze({
    guildOnly:
        (): BuiltInCommandGuard<never, never, GuildMessageRefinement> =>
        ({ message }) =>
            Effect.succeed(evalGuildOnly(message)),
    dmOnly: (): BuiltInCommandGuard<UserOperationFailure> => (context) =>
        evalDmOnly(context.message, nativeGuardAdapter(context)) as Effect.Effect<
            PrefixCommandGuardResult,
            UserOperationFailure
        >,
    // The explicit-ID overload cannot fail, which this single implementation signature does not express
    ownerOnly: ((
        ...ownerIds: [] | [string | readonly string[]]
    ): BuiltInCommandGuard<BotApplicationOperationFailure> => {
        const owners = ownerIds.length === 0 ? undefined : validOwnerIds(ownerIds[0])
        return (context) =>
            evalOwnerOnly(context.message, owners, nativeGuardAdapter(context)) as Effect.Effect<
                PrefixCommandGuardResult,
                BotApplicationOperationFailure
            >
    }) as Guards["ownerOnly"],
    requirePermissions: (
        names: readonly PermissionName[],
        options?: GuardCacheOptions,
    ): BuiltInCommandGuard<GuildOperationFailure | ChannelOperationFailure, never, GuildMessageRefinement> => {
        const required = permissionNames(names)
        const { preferCache } = guardCacheOptions(options, "requirePermissions")
        return (context) =>
            evalRequirePermissions(
                context.message,
                required,
                preferCache,
                nativeGuardAdapter(context),
            ) as Effect.Effect<PrefixCommandGuardResult, GuildOperationFailure | ChannelOperationFailure>
    },
    requireBotPermissions: (
        names: readonly PermissionName[],
        options?: GuardCacheOptions,
    ): BuiltInCommandGuard<
        GuildOperationFailure | ChannelOperationFailure | UserOperationFailure,
        never,
        GuildMessageRefinement
    > => {
        const required = permissionNames(names, "requireBotPermissions")
        const { preferCache } = guardCacheOptions(options, "requireBotPermissions")
        return (context) =>
            evalRequireBotPermissions(
                context.message,
                required,
                preferCache,
                nativeGuardAdapter(context),
            ) as Effect.Effect<
                PrefixCommandGuardResult,
                GuildOperationFailure | ChannelOperationFailure | UserOperationFailure
            >
    },
    requireRoles: ((
        roleIds: readonly string[] | ((context: unknown) => unknown),
        options?: RequireRolesOptions,
    ): BuiltInCommandGuard<GuildOperationFailure, never, GuildMessageRefinement> => {
        const source = typeof roleIds === "function" ? roleIds : requiredRoleIds(roleIds)
        const { mode, preferCache } = requireRolesOptions(options)
        return (context) =>
            evalRequireRoles(
                context,
                context.message,
                source,
                mode,
                preferCache,
                nativeGuardAdapter(context),
            ) as Effect.Effect<PrefixCommandGuardResult, GuildOperationFailure>
    }) as Guards["requireRoles"],
    guildOwnerOnly: (
        options?: GuardCacheOptions,
    ): BuiltInCommandGuard<GuildOperationFailure, never, GuildMessageRefinement> => {
        const { preferCache } = guardCacheOptions(options, "guildOwnerOnly")
        return (context) =>
            evalGuildOwnerOnly(context.message, preferCache, nativeGuardAdapter(context)) as Effect.Effect<
                PrefixCommandGuardResult,
                GuildOperationFailure
            >
    },
    canManage: <const K extends string>(argumentName: K, options?: CanManageGuardOptions): CanManageGuard<K> => {
        const name = canManageArgumentName(argumentName)
        const { checkBot, checkActor, preferCache } = canManageGuardOptions(options)
        return (context) =>
            evalCanManage(
                context,
                context.message,
                name,
                checkBot,
                checkActor,
                preferCache,
                nativeGuardAdapter(context),
            ) as Effect.Effect<PrefixCommandGuardResult, GuildOperationFailure>
    },
    channelOnly: ((
        channelIds: string | readonly string[] | ((context: unknown) => unknown),
        options?: ChannelOnlyOptions,
    ): BuiltInCommandGuard<ChannelOperationFailure> => {
        const source = typeof channelIds === "function" ? channelIds : validChannelIds(channelIds)
        const { includeThreads, preferCache } = channelOnlyOptions(options)
        return (context) =>
            evalChannelOnly(
                context,
                context.message,
                source,
                includeThreads,
                preferCache,
                nativeGuardAdapter(context),
            ) as Effect.Effect<PrefixCommandGuardResult, ChannelOperationFailure>
    }) as Guards["channelOnly"],
    all: ((list: unknown): BuiltInCommandGuard<unknown, unknown> => {
        const checks = guardList<(context: unknown) => unknown>(list, "all")
        return (context) => evalAllGuards(checks, context, nativeGuardAdapter(context))
    }) as Guards["all"],
    any: ((list: unknown, options?: GuardCombinatorOptions): BuiltInCommandGuard<unknown, unknown> => {
        const checks = guardList<(context: unknown) => unknown>(list, "any")
        const { deny } = combinatorOptions(options, "any")
        return (context) => evalAnyGuards(checks, deny, context, nativeGuardAdapter(context))
    }) as Guards["any"],
    not: ((guard: unknown, options?: GuardCombinatorOptions): BuiltInCommandGuard<unknown, unknown> => {
        const check = singleGuard<(context: unknown) => unknown>(guard)
        const { deny } = combinatorOptions(options, "not")
        const denied: PrefixCommandGuardResult = deny === undefined ? false : { deny }
        return (context) => evalNotGuard(check, denied, context, nativeGuardAdapter(context))
    }) as Guards["not"],
})
