import * as Effect from "effect/Effect"
import type { PrefixCommandGuard } from "#sdk/native-commands"
import type { GuardCacheOptions, PrefixCommandGuardResult, RequireRolesOptions } from "#sdk/commands"
import type { PermissionName } from "#sdk/helpers"
import type { Message, MessageCore } from "#sdk/messages"
import type { ChannelOperationFailure } from "#sdk/channels"
import type { GuildOperationFailure } from "#sdk/guilds"
import type { UserOperationFailure } from "#sdk/users"
import type { BotApplicationOperationFailure } from "#sdk/application"
import {
    applicationOwners,
    botSelfIds,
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
     * when its channel belongs to a community
     */
    guildOnly<M extends MessageCore = Message>(): PrefixCommandGuard<never, never, M>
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
    dmOnly<M extends MessageCore = Message>(): PrefixCommandGuard<UserOperationFailure, never, M>
    /**
     * Allow the command only for the owner of the bot's application, as Fluxer reports it.
     * The first invocation reads the owner's user ID with application.fetch, and the guard keeps it for the rest of the
     * client's lifetime, so later invocations decide without a request and an ownership transfer applies to a new client.
     * Invocations that start before the first read completes each read it.
     * A failed read, such as a network failure, timeout or rejection, keeps nothing and fails the guard's Effect with
     * that BotApplicationOperationFailure, which is reported with the command name, and the next invocation reads again
     */
    ownerOnly<M extends MessageCore = Message>(): PrefixCommandGuard<BotApplicationOperationFailure, never, M>
    /**
     * Allow the command only for the given decimal user IDs, such as the bot owner's.
     * An undefined argument, such as an unset environment variable, throws ConfigurationError rather than falling back
     * to the application owner
     */
    ownerOnly<M extends MessageCore = Message>(
        ownerIds: string | readonly string[],
    ): PrefixCommandGuard<never, never, M>
    /**
     * Allow the command only when the invoking member has every named permission in the message's channel, and deny it in
     * direct messages. The guard decides with permissions.fetch and preferCache: It reads the community, member, roles and
     * channel from enabled caches first and fetches only what is missing, at most once each per invocation, then applies
     * permissions.calculate. The reads share one deadline, rest.defaultTimeoutMs, and only fetches count toward it.
     * Cached observations reflect the last applied gateway events, so a permission change that Fluxer has made but the
     * gateway has not yet delivered is not seen. Where a stale grant matters, check again with permissions.fetch before acting.
     * A cached channel without its overwrite list is read again instead of being treated as having no overwrites.
     * In a thread, the guard also reads the thread's parent channel the same way, cache first, and decides as Fluxer
     * does: From the parent channel's permissions, with SendMessages granted exactly when SendMessagesInThreads is.
     * It does not check whether the member can see a private thread or whether the thread is archived or locked.
     * Fluxer sends a channel's permission overwrite list, empty when there are none. When Fluxer sent the channel
     * without its permission overwrite list, its permissions cannot be confirmed, so the guard denies the command
     * rather than guessing.
     * Every other failed read fails the command, which is reported with the command name.
     * The decision does not guarantee that Fluxer allows a later action. A timed-out member keeps its permission bits,
     * but Fluxer blocks sending, editing and publishing own messages, reacting, uploading, typing, changing the own
     * nickname, writing in threads and joining voice, so check members.timeoutState as well.
     * The denial names each missing permission by Fluxer's label, such as Manage community
     */
    requirePermissions<M extends MessageCore = Message>(
        names: readonly PermissionName[],
    ): PrefixCommandGuard<GuildOperationFailure | ChannelOperationFailure, never, M>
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
     * The denial names each permission the bot is missing by Fluxer's label, such as Manage messages
     */
    requireBotPermissions<M extends MessageCore = Message>(
        names: readonly PermissionName[],
        options?: GuardCacheOptions,
    ): PrefixCommandGuard<GuildOperationFailure | ChannelOperationFailure | UserOperationFailure, never, M>
    /**
     * Allow the command only when the invoking member holds required community roles, and deny it in direct messages.
     * Pass one or more positive decimal role IDs in an array. By default (`options.mode: "any"`), holding at least one
     * listed role allows the command. Set `options.mode: "all"` to require every listed role.
     * By default (`options.preferCache: true`), the guard checks the enabled member cache with members.get first and
     * falls back to members.fetch when absent. Set `options.preferCache: false` to fetch the member remotely on every
     * invocation. A failed member fetch fails the guard's Effect with GuildOperationFailure, which is reported with the
     * command name
     */
    requireRoles<M extends MessageCore = Message>(
        roleIds: readonly string[],
        options?: RequireRolesOptions,
    ): PrefixCommandGuard<GuildOperationFailure, never, M>
    /**
     * Allow the command only when the invoking user is the community's owner (`guild.ownerId === message.author.id`),
     * and deny it in direct messages.
     * By default (`options.preferCache: true`), the guard checks the enabled community cache with guilds.get first and
     * falls back to guilds.fetch when absent. Set `options.preferCache: false` to fetch the community remotely on every
     * invocation. A failed community fetch fails the guard's Effect with GuildOperationFailure, which is reported with
     * the command name
     */
    guildOwnerOnly<M extends MessageCore = Message>(
        options?: GuardCacheOptions,
    ): PrefixCommandGuard<GuildOperationFailure, never, M>
}

/**
 * Built-in native command guards, namely guildOnly, dmOnly, ownerOnly, guildOwnerOnly, requirePermissions,
 * requireBotPermissions and requireRoles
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
        <M extends MessageCore>(): PrefixCommandGuard<never, never, M> =>
        ({ message }) =>
            Effect.succeed(inGuild(message) || { deny: guardDenials.guildOnly }),
    dmOnly:
        <M extends MessageCore>(): PrefixCommandGuard<UserOperationFailure, never, M> =>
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
    ownerOnly: (<M extends MessageCore>(
        ...ownerIds: [] | [string | readonly string[]]
    ): PrefixCommandGuard<BotApplicationOperationFailure, never, M> => {
        const decide = (allowed: boolean): PrefixCommandGuardResult => allowed || { deny: guardDenials.ownerOnly }
        if (ownerIds.length === 0)
            return ({ client, message }) =>
                Effect.suspend(() => {
                    const known = applicationOwners.get(client)
                    if (known !== undefined) return Effect.succeed(decide(known === message.author.id))
                    return client.application.fetch().pipe(
                        Effect.map(({ ownerId }) => {
                            applicationOwners.set(client, ownerId)
                            return decide(ownerId === message.author.id)
                        }),
                    )
                })
        const owners = validOwnerIds(ownerIds[0])
        return ({ message }) => Effect.succeed(decide(owners.has(message.author.id)))
    }) as Guards["ownerOnly"],
    requirePermissions: <M extends MessageCore>(
        names: readonly PermissionName[],
    ): PrefixCommandGuard<GuildOperationFailure | ChannelOperationFailure, never, M> => {
        const required = permissionNames(names)
        return ({ client, message }) =>
            inGuild(message)
                ? client.permissions
                      .fetch(
                          { guildId: message.guildId, userId: message.author.id, channelId: message.channelId },
                          { preferCache: true },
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
    requireBotPermissions: <M extends MessageCore>(
        names: readonly PermissionName[],
        options?: GuardCacheOptions,
    ): PrefixCommandGuard<GuildOperationFailure | ChannelOperationFailure | UserOperationFailure, never, M> => {
        const required = permissionNames(names, "requireBotPermissions")
        const { preferCache } = guardCacheOptions(options, "requireBotPermissions")
        return ({ client, message }) =>
            inGuild(message)
                ? Effect.gen(function* () {
                      const selfUser = yield* client.users.getSelf()
                      let botId = selfUser?.id ?? botSelfIds.get(client)
                      if (botId === undefined) {
                          const fetched = yield* client.users.fetchSelf()
                          botId = fetched.id
                          botSelfIds.set(client, botId)
                      }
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
    requireRoles: <M extends MessageCore>(
        roleIds: readonly string[],
        options?: RequireRolesOptions,
    ): PrefixCommandGuard<GuildOperationFailure, never, M> => {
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
    guildOwnerOnly: <M extends MessageCore>(
        options?: GuardCacheOptions,
    ): PrefixCommandGuard<GuildOperationFailure, never, M> => {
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
})
