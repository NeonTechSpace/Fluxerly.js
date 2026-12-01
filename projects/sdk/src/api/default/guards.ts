import type {
    CanManageGuardOptions,
    GuardCacheOptions,
    GuildMessageRefinement,
    PrefixCommandGuardResult,
    RequireRolesOptions,
} from "#sdk/commands"
import type { PrefixCommandContext } from "#sdk/default-commands"
import type { MemberReference } from "#sdk/guilds"
import type { PermissionName } from "#sdk/helpers"
import type { MessageCore } from "#sdk/messages"
import {
    applicationOwners,
    botSelfIds,
    canManageArgumentName,
    canManageGuardOptions,
    canManageTarget,
    guardCacheOptions,
    guardDenials,
    hasRequiredRoles,
    inGuild,
    missingPermissions,
    notPrivateChannel,
    ownerIds as validOwnerIds,
    permissionNames,
    requiredRoleIds,
    requireRolesOptions,
} from "#sdk/internal/command-guards"
import { isUnconfirmedPermissions } from "#sdk/internal/permissions"
import { orThrow } from "./results.js"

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
     * Invocations that start before the first read completes each read it.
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
     * Pass one or more positive decimal role IDs in an array. By default (`options.mode: "any"`), holding at least one
     * listed role allows the command. Set `options.mode: "all"` to require every listed role.
     * By default (`options.preferCache: true`), the guard checks the enabled member cache with members.get first and
     * falls back to members.fetch when absent. Set `options.preferCache: false` to fetch the member remotely on every
     * invocation. A failed member fetch fails the command, which is reported with the command name.
     * Narrows `context.message.guildId` to `string` in `afterParse`, `cooldown.key` and `execute`
     */
    requireRoles(roleIds: readonly string[], options?: RequireRolesOptions): BuiltInCommandGuard<GuildMessageRefinement>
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
     * By default (`checkActor: true`, `checkBot: true`), both the invoking member and the bot must outrank the target member, checked concurrently with `client.members.fetchCanManage` using `preferCache` (default true).
     * Set `checkActor: false` or `checkBot: false` to skip one of the checks. At least one check must stay enabled.
     * Denies in direct messages, allows when an optional `member` argument is omitted, and reports a failed fetch with the command name.
     * Invalid argument names or options throw ConfigurationError when the guard is created
     */
    canManage<const K extends string>(argumentName: K, options?: CanManageGuardOptions): CanManageGuard<K>
}

/**
 * Built-in command guards, namely guildOnly, dmOnly, ownerOnly, guildOwnerOnly, requirePermissions,
 * requireBotPermissions, requireRoles and canManage
 *
 * @category Commands
 */
export const guards: Guards = Object.freeze({
    guildOnly:
        (): BuiltInCommandGuard<GuildMessageRefinement> =>
        ({ message }) =>
            inGuild(message) || { deny: guardDenials.guildOnly },
    dmOnly:
        (): BuiltInCommandGuard =>
        async ({ client, message, signal }) => {
            const denied = { deny: guardDenials.dmOnly }
            if (inGuild(message)) return denied
            if (client.directMessages.get(message.channelId) !== undefined) return true
            if (client.channels.get(message.channelId) !== undefined) return denied
            const read = await client.directMessages.fetch(message.channelId, { signal })
            if (read.isOk()) return true
            // A non-private answer is the expected result in a community channel and becomes the reported denial
            if (notPrivateChannel(read.error)) return denied
            throw read.error
        },
    ownerOnly: (...ownerIds: [] | [string | readonly string[]]): BuiltInCommandGuard => {
        const denied = { deny: guardDenials.ownerOnly }
        if (ownerIds.length === 0)
            return async ({ client, message, signal }) => {
                let owner = applicationOwners.get(client)
                if (owner === undefined) {
                    owner = orThrow(await client.application.fetch({ signal })).ownerId
                    applicationOwners.set(client, owner)
                }
                return owner === message.author.id || denied
            }
        const owners = validOwnerIds(ownerIds[0])
        return ({ message }) => owners.has(message.author.id) || denied
    },
    requirePermissions: (
        names: readonly PermissionName[],
        options?: GuardCacheOptions,
    ): BuiltInCommandGuard<GuildMessageRefinement> => {
        const required = permissionNames(names)
        const { preferCache } = guardCacheOptions(options, "requirePermissions")
        return async ({ client, message, signal }) => {
            if (!inGuild(message)) return { deny: guardDenials.guildOnly }
            const read = await client.permissions.fetch(
                { guildId: message.guildId, userId: message.author.id, channelId: message.channelId },
                { preferCache, signal },
            )
            if (read.isErr() && isUnconfirmedPermissions(read.error)) return { deny: guardDenials.unconfirmedChannel }
            const bits = orThrow(read)
            const missing = missingPermissions(bits, required)
            return missing.length === 0 || { deny: guardDenials.missing(missing) }
        }
    },
    requireBotPermissions: (
        names: readonly PermissionName[],
        options?: GuardCacheOptions,
    ): BuiltInCommandGuard<GuildMessageRefinement> => {
        const required = permissionNames(names, "requireBotPermissions")
        const { preferCache } = guardCacheOptions(options, "requireBotPermissions")
        return async ({ client, message, signal }) => {
            if (!inGuild(message)) return { deny: guardDenials.guildOnly }
            let botId = client.users.getSelf()?.id ?? botSelfIds.get(client)
            if (botId === undefined) {
                botId = orThrow(await client.users.fetchSelf({ signal })).id
                botSelfIds.set(client, botId)
            }
            const read = await client.permissions.fetch(
                { guildId: message.guildId, userId: botId, channelId: message.channelId },
                { preferCache, signal },
            )
            if (read.isErr() && isUnconfirmedPermissions(read.error)) return { deny: guardDenials.unconfirmedChannel }
            const bits = orThrow(read)
            const missing = missingPermissions(bits, required)
            return missing.length === 0 || { deny: guardDenials.botMissing(missing) }
        }
    },
    requireRoles: (
        roleIds: readonly string[],
        options?: RequireRolesOptions,
    ): BuiltInCommandGuard<GuildMessageRefinement> => {
        const required = requiredRoleIds(roleIds)
        const { mode, preferCache } = requireRolesOptions(options)
        const denied = { deny: guardDenials.missingRoles(mode) }
        return async ({ client, message, signal }) => {
            if (!inGuild(message)) return { deny: guardDenials.guildOnly }
            const target = { guildId: message.guildId, userId: message.author.id }
            const member =
                (preferCache ? client.members.get(target) : undefined) ??
                orThrow(await client.members.fetch(target, { signal }))
            return hasRequiredRoles(member.roleIds, required, mode) || denied
        }
    },
    guildOwnerOnly: (options?: GuardCacheOptions): BuiltInCommandGuard<GuildMessageRefinement> => {
        const { preferCache } = guardCacheOptions(options, "guildOwnerOnly")
        const denied = { deny: guardDenials.guildOwnerOnly }
        return async ({ client, message, signal }) => {
            if (!inGuild(message)) return { deny: guardDenials.guildOnly }
            const guild =
                (preferCache ? client.guilds.get(message.guildId) : undefined) ??
                orThrow(await client.guilds.fetch(message.guildId, { signal }))
            return guild.ownerId === message.author.id || denied
        }
    },
    canManage: <const K extends string>(argumentName: K, options?: CanManageGuardOptions): CanManageGuard<K> => {
        const name = canManageArgumentName(argumentName)
        const { checkBot, checkActor, preferCache } = canManageGuardOptions(options)
        return async (context) => {
            const target = canManageTarget(context, name)
            if (target._tag === "GuildOnly") return { deny: guardDenials.guildOnly }
            if (target._tag === "Skip") return true
            const { client, message, signal } = context
            if (checkActor && checkBot) {
                const controller = new AbortController()
                const onAbort = () => controller.abort()
                if (signal.aborted) controller.abort()
                else signal.addEventListener("abort", onAbort, { once: true })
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
                        client.members
                            .fetchCanManage(target.member, {
                                actorUserId: message.author.id,
                                preferCache,
                                signal: controller.signal,
                            })
                            .mapErr(fail),
                        client.members
                            .fetchCanManage(target.member, {
                                preferCache,
                                signal: controller.signal,
                            })
                            .mapErr(fail),
                    ])
                    if (failed) throw firstError
                    if (!orThrow(actorRead)) return { deny: guardDenials.cannotManageActor }
                    if (!orThrow(botRead)) return { deny: guardDenials.cannotManageBot }
                    return true
                } finally {
                    signal.removeEventListener("abort", onAbort)
                }
            }
            if (checkActor) {
                const allowed = orThrow(
                    await client.members.fetchCanManage(target.member, {
                        actorUserId: message.author.id,
                        preferCache,
                        signal,
                    }),
                )
                return allowed || { deny: guardDenials.cannotManageActor }
            }
            const allowed = orThrow(
                await client.members.fetchCanManage(target.member, {
                    preferCache,
                    signal,
                }),
            )
            return allowed || { deny: guardDenials.cannotManageBot }
        }
    },
})
