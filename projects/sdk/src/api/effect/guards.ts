import * as Effect from "effect/Effect"
import type { PrefixCommandContext, PrefixCommandGuard } from "#sdk/native-commands"
import type {
    CanManageGuardOptions,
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
    canManageTarget,
    channelIds as validChannelIds,
    combinatorOptions,
    getClientOwner,
    guardCacheOptions,
    guardDenials,
    guardList,
    guardVerdict,
    hasRequiredRoles,
    inGuild,
    missingPermissions,
    notPrivateChannel,
    ownerIds as validOwnerIds,
    pendingNativeApplicationOwners,
    pendingNativeBotSelfIds,
    permissionNames,
    requiredRoleIds,
    requireRolesOptions,
    singleflightEffect,
    singleGuard,
} from "#sdk/internal/command-guards"
import { isUnconfirmedPermissions } from "#sdk/internal/permissions"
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
            : Effect.die(new ConfigurationError("command", "A command guard must return an Effect"))
    })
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
     * Pass one or more positive decimal role IDs in an array. By default (`options.mode: "any"`), holding at least one
     * listed role allows the command. Set `options.mode: "all"` to require every listed role.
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
     * Denies in direct messages, allows when an optional `member` argument is omitted, and fails the guard's Effect with GuildOperationFailure when a fetch fails, which is reported with the command name.
     * Invalid argument names or options throw ConfigurationError when the guard is created
     */
    canManage<const K extends string>(argumentName: K, options?: CanManageGuardOptions): CanManageGuard<K>
    /**
     * Allow the command only in one of the given positive decimal channel IDs.
     * Invalid or empty channel IDs throw ConfigurationError when the guard is created
     */
    channelOnly(channelIds: string | readonly string[]): BuiltInCommandGuard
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
            Effect.succeed(inGuild(message) || { deny: guardDenials.guildOnly }),
    dmOnly:
        (): BuiltInCommandGuard<UserOperationFailure> =>
        ({ client, message }) =>
            Effect.gen(function* () {
                const denied = { deny: guardDenials.dmOnly }
                if (inGuild(message)) return denied
                if ((yield* client.directMessages.get(message.channelId)) !== undefined) return true
                if ((yield* client.channels.get(message.channelId)) !== undefined) return denied
                // A non-private answer is the expected result in a community channel and becomes the reported denial
                return yield* client.directMessages.fetch(message.channelId).pipe(
                    Effect.as<PrefixCommandGuardResult>(true),
                    Effect.catchIf(notPrivateChannel, () => Effect.succeed(denied)),
                )
            }),
    // The explicit-ID overload cannot fail, which this single implementation signature does not express
    ownerOnly: ((
        ...ownerIds: [] | [string | readonly string[]]
    ): BuiltInCommandGuard<BotApplicationOperationFailure> => {
        const decide = (allowed: boolean): PrefixCommandGuardResult => allowed || { deny: guardDenials.ownerOnly }
        if (ownerIds.length === 0)
            return ({ client, message }) =>
                singleflightEffect(applicationOwners, pendingNativeApplicationOwners, client, () =>
                    Effect.map(client.application.fetch(), ({ ownerId }) => ownerId),
                ).pipe(Effect.map((ownerId) => decide(ownerId === message.author.id)))
        const owners = validOwnerIds(ownerIds[0])
        return ({ message }) => Effect.succeed(decide(owners.has(message.author.id)))
    }) as Guards["ownerOnly"],
    requirePermissions: (
        names: readonly PermissionName[],
        options?: GuardCacheOptions,
    ): BuiltInCommandGuard<GuildOperationFailure | ChannelOperationFailure, never, GuildMessageRefinement> => {
        const required = permissionNames(names)
        const { preferCache } = guardCacheOptions(options, "requirePermissions")
        return ({ client, message }) =>
            inGuild(message)
                ? client.permissions
                      .fetch(
                          { guildId: message.guildId, userId: message.author.id, channelId: message.channelId },
                          { preferCache },
                      )
                      .pipe(
                          Effect.map((bits): PrefixCommandGuardResult => {
                              const missing = missingPermissions(bits, required)
                              return missing.length === 0 || { deny: guardDenials.missing(missing) }
                          }),
                          // The unconfirmed channel is an expected denial, any other failure fails the command
                          Effect.catchIf(isUnconfirmedPermissions, () =>
                              Effect.succeed<PrefixCommandGuardResult>({ deny: guardDenials.unconfirmedChannel }),
                          ),
                      )
                : Effect.succeed({ deny: guardDenials.guildOnly })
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
        return ({ client, message }) =>
            inGuild(message)
                ? Effect.gen(function* () {
                      const selfUser = yield* client.users.getSelf()
                      const botId =
                          selfUser?.id ??
                          (yield* singleflightEffect(botSelfIds, pendingNativeBotSelfIds, client, () =>
                              Effect.map(client.users.fetchSelf(), ({ id }) => id),
                          ))
                      return yield* client.permissions
                          .fetch(
                              { guildId: message.guildId, userId: botId, channelId: message.channelId },
                              { preferCache },
                          )
                          .pipe(
                              Effect.map((bits): PrefixCommandGuardResult => {
                                  const missing = missingPermissions(bits, required)
                                  return missing.length === 0 || { deny: guardDenials.botMissing(missing) }
                              }),
                              // The unconfirmed channel is an expected denial, any other failure fails the command
                              Effect.catchIf(isUnconfirmedPermissions, () =>
                                  Effect.succeed<PrefixCommandGuardResult>({ deny: guardDenials.unconfirmedChannel }),
                              ),
                          )
                  })
                : Effect.succeed({ deny: guardDenials.guildOnly })
    },
    requireRoles: (
        roleIds: readonly string[],
        options?: RequireRolesOptions,
    ): BuiltInCommandGuard<GuildOperationFailure, never, GuildMessageRefinement> => {
        const required = requiredRoleIds(roleIds)
        const { mode, preferCache } = requireRolesOptions(options)
        const denied: PrefixCommandGuardResult = { deny: guardDenials.missingRoles(mode) }
        return ({ client, message }) =>
            inGuild(message)
                ? Effect.gen(function* () {
                      const target = { guildId: message.guildId, userId: message.author.id }
                      const cached = preferCache ? yield* client.members.get(target) : undefined
                      const member = cached ?? (yield* client.members.fetch(target))
                      return hasRequiredRoles(member.roleIds, required, mode) || denied
                  })
                : Effect.succeed({ deny: guardDenials.guildOnly })
    },
    guildOwnerOnly: (
        options?: GuardCacheOptions,
    ): BuiltInCommandGuard<GuildOperationFailure, never, GuildMessageRefinement> => {
        const { preferCache } = guardCacheOptions(options, "guildOwnerOnly")
        const denied: PrefixCommandGuardResult = { deny: guardDenials.guildOwnerOnly }
        return ({ client, message }) =>
            inGuild(message)
                ? Effect.gen(function* () {
                      const cached = preferCache ? yield* client.guilds.get(message.guildId) : undefined
                      const guild = cached ?? (yield* client.guilds.fetch(message.guildId))
                      return guild.ownerId === message.author.id || denied
                  })
                : Effect.succeed({ deny: guardDenials.guildOnly })
    },
    canManage: <const K extends string>(argumentName: K, options?: CanManageGuardOptions): CanManageGuard<K> => {
        const name = canManageArgumentName(argumentName)
        const { checkBot, checkActor, preferCache } = canManageGuardOptions(options)
        return (context) =>
            Effect.gen(function* () {
                const target = yield* Effect.sync(() => canManageTarget(context, name))
                if (target._tag === "GuildOnly") return { deny: guardDenials.guildOnly }
                if (target._tag === "Skip") return true
                const { client, message } = context
                if (checkActor && checkBot) {
                    const owner = getClientOwner(client)
                    if (owner !== undefined) {
                        const both = yield* fetchCanManageBoth(owner, target.member, message.author.id, { preferCache })
                        if (!both.actorCanManage) return { deny: guardDenials.cannotManageActor }
                        if (!both.botCanManage) return { deny: guardDenials.cannotManageBot }
                        return true
                    }
                    const [actorAllowed, botAllowed] = yield* Effect.all(
                        [
                            client.members.fetchCanManage(target.member, {
                                actorUserId: message.author.id,
                                preferCache,
                            }),
                            client.members.fetchCanManage(target.member, { preferCache }),
                        ],
                        { concurrency: 2 },
                    )
                    if (!actorAllowed) return { deny: guardDenials.cannotManageActor }
                    if (!botAllowed) return { deny: guardDenials.cannotManageBot }
                    return true
                }
                if (checkActor) {
                    const allowed = yield* client.members.fetchCanManage(target.member, {
                        actorUserId: message.author.id,
                        preferCache,
                    })
                    return allowed || { deny: guardDenials.cannotManageActor }
                }
                const allowed = yield* client.members.fetchCanManage(target.member, { preferCache })
                return allowed || { deny: guardDenials.cannotManageBot }
            })
    },
    channelOnly: (channelIds: string | readonly string[]): BuiltInCommandGuard => {
        const allowed = validChannelIds(channelIds)
        const denied: PrefixCommandGuardResult = { deny: guardDenials.channelOnly }
        return ({ message }) => Effect.succeed(allowed.has(message.channelId) || denied)
    },
    all: ((list: unknown): BuiltInCommandGuard<unknown, unknown> => {
        const checks = guardList<(context: unknown) => unknown>(list, "all")
        return (context) =>
            Effect.gen(function* () {
                for (const check of checks) {
                    const verdict = guardVerdict(yield* runNativeGuard(check, context))
                    if (verdict !== true) return verdict.reason === undefined ? false : { deny: verdict.reason }
                }
                return true
            })
    }) as Guards["all"],
    any: ((list: unknown, options?: GuardCombinatorOptions): BuiltInCommandGuard<unknown, unknown> => {
        const checks = guardList<(context: unknown) => unknown>(list, "any")
        const { deny } = combinatorOptions(options, "any")
        return (context) =>
            Effect.gen(function* () {
                let firstReason: string | undefined
                for (const check of checks) {
                    const verdict = guardVerdict(yield* runNativeGuard(check, context))
                    if (verdict === true) return true
                    if (firstReason === undefined && verdict.reason !== undefined) firstReason = verdict.reason
                }
                if (deny !== undefined) return { deny }
                return firstReason === undefined ? false : { deny: firstReason }
            })
    }) as Guards["any"],
    not: ((guard: unknown, options?: GuardCombinatorOptions): BuiltInCommandGuard<unknown, unknown> => {
        const check = singleGuard<(context: unknown) => unknown>(guard)
        const { deny } = combinatorOptions(options, "not")
        const denied: PrefixCommandGuardResult = deny === undefined ? false : { deny }
        return (context) =>
            Effect.map(runNativeGuard(check, context), (result) => (guardVerdict(result) === true ? denied : true))
    }) as Guards["not"],
})
