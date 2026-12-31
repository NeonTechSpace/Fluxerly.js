---
title: Read communities and plan permission-aware work
navTitle: Communities & permissions
description: Read communities, members and channels, calculate permissions, grant roles and moderate members deliberately
search:
    - slowmode
    - NeonFlux
---

A [community](/docs/glossary/#guild), called a guild in the API, has its own [members](/docs/glossary/#member), [roles](/docs/glossary/#role) and channels. Each kind of community data comes from its own request: Fetching a community does not load its members or roles. Fetch the data a decision needs, then let Fluxer check the final request, because a permission calculated locally does not authorize anything by itself

## Read a community and one member together

Add this helper to a module that already has a bot [`Client`](/docs/api/js-ts/client/)

```ts
import type { Client } from "@neontechspace/fluxerly"

export async function readGuildMember(client: Client, guildId: string, userId: string) {
    const [guild, member] = await Promise.all([
        client.guilds.fetch(guildId),
        client.members.fetch({ guildId, userId }),
    ])

    if (guild.isErr()) return guild
    if (member.isErr()) return member

    return { guild: guild.value, member: member.value }
}
```

The returned objects are [frozen snapshots](/docs/glossary/#frozen-snapshot) that do not change afterward

A member's [`user`](/docs/api/js-ts/guilds-and-members/#guildmember-user) holds the account's display name, avatar and `flags` bitfield, which can differ from the member's nickname and avatar in this community. Test account flags with `UserFlags` (such as `Staff`, `Partner`, `BugHunter`, `FriendlyBot`, `FriendlyBotManualApproval`, `Spammer` and `ProfileHidden`)

A community's [`badgeIds`](/docs/api/js-ts/guilds-and-members/#guild-badgeids) name its custom badges, and [`instance.fetchBadges`](/docs/api/js-ts/client-and-lifecycle/#instance-fetchbadges) reads their names and images (accepting an optional `version` tag to reuse Fluxer's cached catalog). Communities also carry `rulesChannelId`, `vanityUrlCode`, `nsfwLevel`, image dimensions (`bannerWidth`, `bannerHeight`, `splashWidth`, `splashHeight`, `embedSplashWidth`, `embedSplashHeight`), `features` (matched against `GuildFeatures`) and `disabledOperations`, which can be tested with `GuildDisabledOperations` (`PushNotifications`, `EveryoneMentions`, `TypingEvents`, `InstantInvites`, `SendMessage`, `Reactions` and `MemberListUpdates`) to see which actions Fluxer has temporarily paused. Calling `client.guilds.leave(guildId, { deleteMessages: true })` leaves a community while also requesting deletion of the bot's authored messages there

- **Users and profiles:** Call `client.users.fetchSelf()` for `SelfUser` (including private account fields when Fluxer supplies them, while `cache.users` stores only public `User` fields so snapshots never retain private data), `client.users.fetchProfile(userId, { guildId, withMutualFriends, withMutualGuilds })` for contextual `guildMember`, `mutualFriends`, `mutualGuilds` and `connectedAccounts` (`UserConnection`, with `ConnectionTypes` and `ConnectionVisibilityFlags`), and `client.users.checkTag({ username, discriminator })` to check whether a username tag is already taken
- **Application, gifts and assets:** Call `client.application.fetch()` for `owner`, `bot` (without its token), `redirectUris` and `verifyKey`, `client.gifts.fetch(code)` to read gift metadata (`GiftDurationTypes`) without redeeming the code, and `assets` helpers `directMessageIcon`, `webhookAvatar`, `profileBadge` and `displayMemberBanner` alongside media-proxy `quality` (`AssetQualities`) and `download` options

The bot must be a member of the community for [`Guilds.fetch`](/docs/api/js-ts/guilds-and-members/#guilds-fetch) to succeed, and the result does not include the member list. The two reads are separate observations, so neither proves that a later role action will still be allowed

The `guildHealthUpdate` event reports lag and recovery of a community's server through `guildId` and `degraded`. A degraded server is lagging, not disconnected or unavailable. The notice does not reconnect the client or invalidate community caches

## List channels by type

Each channel has a `type`. Comparing it with a `ChannelType` constant tells TypeScript which fields that channel has, such as `topic` for text channels or `bitrate` for voice channels. While `ChannelType` also defines `ChannelType.DM` (`1`) and `ChannelType.GroupDM` (`3`) for private conversations, `GuildChannel.type` narrows to `GuildChannelType | "unknown"` so switches over community channels stay exhaustive without DM branches

```ts
import { ChannelType, type Client, type GuildChannel } from "@neontechspace/fluxerly"

function describeChannel(channel: GuildChannel): string {
    const name = channel.name ?? channel.id
    switch (channel.type) {
        case ChannelType.Text:
            return `#${name}: ${channel.topic ?? "no topic"}`
        case ChannelType.Announcement:
            return `#${name}: announcements, ${channel.topic ?? "no topic"}`
        case ChannelType.Voice:
            return `${name}: voice at ${channel.bitrate ?? "unknown"} bps`
        case ChannelType.Stage:
            return `${name}: stage channel`
        case ChannelType.Category:
            return `${name}: category`
        case ChannelType.Link:
            return `${name}: link to ${channel.url ?? "an unknown address"}`
        case ChannelType.Forum:
        case ChannelType.Media:
            return `${name}: posts with ${channel.availableTags?.length ?? 0} tags`
        case ChannelType.AnnouncementThread:
        case ChannelType.PublicThread:
        case ChannelType.PrivateThread:
            return `${name}: thread in ${channel.parentId}`
        case "unknown":
            console.warn(`Channel ${channel.id} has type ${channel.rawType}, which this SDK version does not know`)
            return `${name}: unsupported type ${channel.rawType}`
    }
}

export async function listChannels(client: Client, guildId: string) {
    const channels = await client.channels.fetchAll(guildId)
    return channels.map((list) => list.map(describeChannel))
}
```

The `channels.fetchAll` method returns only the channels the bot can see. A channel type that Fluxer adds later, which this SDK version does not know yet, arrives with `type` set to `"unknown"` and the number Fluxer sent in `rawType`. Handling the `"unknown"` case makes the `switch` complete, so TypeScript can check that every case returns a value

Announcement channels have the same topic and message fields as text channels. See [announcement channels](/docs/announcement-channels/) to create or convert one, publish a message and follow it from a text channel in the same community or another one

Threads, forum channels and media channels have their own types as well. See [threads](/docs/threads/) and [forum channels](/docs/forum-channels/) for their fields

## Reorder channels and check the result

To move a single channel into another category (or out of one with `null`), pass `parentId` to `channels.edit`. To move several channels or set sibling positions at once, call `channels.reorder`, which sends a list of moves that Fluxer applies one after another. If a later move fails, the earlier moves stay applied, and the error does not list which ones finished. Keep the failure, then read the channels to see their actual parents and positions before sending any move again. To delete a channel and also delete the bot's own messages in it, pass `{ deleteMessages: true }` to `channels.delete`

```ts
import { describeError, type ChannelPosition, type Client } from "@neontechspace/fluxerly"

export async function reorderChannels(client: Client, guildId: string, positions: readonly ChannelPosition[]) {
    const reordered = await client.channels.reorder(guildId, positions)
    if (reordered.isOk()) return reordered

    const actual = await client.channels.fetchAll(guildId)
    if (actual.isErr()) {
        console.error("Could not read the channels after a failed reorder:", describeError(actual.error))
    } else {
        const layout = actual.value.map(({ id, parentId, position }) => ({ id, parentId, position }))
        console.warn("Reorder failed, channels now:", JSON.stringify(layout))
    }
    return reordered
}
```

A failed read says nothing about whether the moves applied. The logged list holds the channels the bot can see, without threads. Compare it with the intended layout and send only the moves that are still missing

With the native Effect API, `Effect.tapError` runs the read while the reorder failure stays in the error channel. The read's own failure is caught, so it cannot replace the reorder failure:

```ts
import { Effect } from "effect"
import type { ChannelPosition, Client } from "@neontechspace/fluxerly/effect"

export function reorderChannelsWithEffect(client: Client, guildId: string, positions: readonly ChannelPosition[]) {
    return client.channels.reorder(guildId, positions).pipe(
        Effect.tapError(() =>
            client.channels.fetchAll(guildId).pipe(
                Effect.flatMap(channels => {
                    const layout = channels.map(({ id, parentId, position }) => ({ id, parentId, position }))
                    return Effect.logWarning("Reorder failed, channels now", JSON.stringify(layout))
                }),
                Effect.catch(error => Effect.logError("Could not read the channels after a failed reorder", error)),
            ),
        ),
    )
}
```

## Read the member verification level

The community's `verificationLevel` describes its member verification policy. The `GuildVerificationLevels` constants range from `None` through `High`. Fluxer retired its phone-verification level, so there is no `VeryHigh` constant. This policy is separate from the [two-factor requirement for moderation](/docs/guilds-and-permissions/#communities-that-require-two-factor-authentication)

## Check permissions using available data

### Set slowmode with NeonFlux

Send `!slowmode 10` to set a ten-second wait between messages in the current text channel. Send `!slowmode 0` to turn it off. This smaller version of [NeonFlux's `!mod slowmode` command](https://github.com/NeonTechSpace/NeonFlux/blob/6a42bce3e5c71c6b568f0d6bca524559450dad9a/projects/bot/src/moderation-command.ts#L529-L541) edits only the channel where the [guards](/docs/commands/#guard-limit-and-wrap-commands) checked both accounts

Choose **Open in Playground**, then **Run**. No token is needed

1. As **Member**, send `!slowmode 10`. The reply names the missing permission and the bot sends no channel edit
2. Switch to **Owner** and send the same command. The REST inspector shows one `PATCH` request with `rate_limit_per_user` set to `10`
3. Choose **Share**, then **Download Tests** (under **More** on small screens). The ZIP includes the bot and an [offline test](/docs/testing/) that checks both replies

```ts playground
import { ChannelType, defineBot, errors, guards, orThrow, permissionBits, runBot } from "@neontechspace/fluxerly"

// Grant the simulated bot only the access this example uses
export const simulateWorld = {
    botPermissions: permissionBits.from(["ViewChannel", "SendMessages", "ReadMessageHistory", "ManageChannels"]),
    enforcePermissions: true,
}

export const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            slowmode: {
                description: "Set the wait between messages in this text channel",
                guard: [
                    guards.requirePermissions(["ManageChannels"], { preferCache: false }),
                    guards.requireBotPermissions(["ManageChannels"], { preferCache: false }),
                    async ({ client, message, signal }) => {
                        const channel = orThrow(await client.channels.fetch(message.channelId, { signal }))
                        return channel.type === ChannelType.Text || { deny: "Use a community text channel" }
                    },
                ],
                arguments: { seconds: { type: "integer", min: 0, max: 21_600 } },
                execute: async ({ client, message, values, reply, signal }) => {
                    const options = { signal, timeoutMs: 5_000 }
                    const edited = await client.channels.edit(
                        message.channelId,
                        { rateLimitPerUser: values.seconds },
                        options,
                    )
                    if (edited.isErr()) {
                        if (errors.outcome(edited.error) !== "unknown") return edited
                        const current = await client.channels.fetch(message.channelId, options)
                        if (current.isErr()) return current
                        const channel = current.value
                        if (channel.type !== ChannelType.Text || channel.rateLimitPerUser !== values.seconds) {
                            return edited
                        }
                    }
                    return reply(`Slowmode is ${values.seconds}s`)
                },
            },
        },
    },
})

if (import.meta.main) await runBot({ token: process.env.FLUXER_BOT_TOKEN, ...bot })
```

An edit can take effect even if its response never arrives. Like [NeonFlux](https://github.com/NeonTechSpace/NeonFlux/blob/6a42bce3e5c71c6b568f0d6bca524559450dad9a/projects/bot/src/action-executor.ts#L322-L335), the bot reads the channel once after an [uncertain write](/docs/reliability/#send-once-when-the-outcome-is-uncertain). It confirms the setting only if the read matches and returns any unresolved failure to the command router for logging

On a real server the bot needs `ManageChannels` plus `ViewChannel`, `SendMessages` and `ReadMessageHistory` for replies. Check the community's [two-factor requirement](/docs/guilds-and-permissions/#communities-that-require-two-factor-authentication) before turning on moderation

### Calculate permissions from roles

Check whether a member has the `ManageRoles` permission from data the application already holds. Supply a [`PermissionInput`](/docs/api/js-ts/roles-and-permissions/#permissioninput) with the community, the member, every role in `member.roleIds`, the implicit everyone role whose ID equals `guild.id` and, optionally, the target channel

```ts
import { Permissions, type Client, type PermissionInput } from "@neontechspace/fluxerly"

export function hasManageRoles(client: Client, input: PermissionInput) {
    const calculated = client.permissions.calculate(input)
    return (calculated & Permissions.ManageRoles) === Permissions.ManageRoles
}
```

The calculation throws `GuildOperationError` with reason `input` if the supplied data is inconsistent or incomplete

A thread has no permission overwrites of its own, because Fluxer calculates its permissions in its parent channel. To check a thread, supply the thread as `channel` and its parent channel as `parentChannel`. The calculation then uses the parent's overwrites and grants `SendMessages` exactly when `SendMessagesInThreads` is granted, as Fluxer does. A thread without its parent, or with another channel as `parentChannel`, fails with reason `input`. The [`permissions.fetch`](/docs/api/js-ts/roles-and-permissions/#permissionhelpers-fetch) method reads the parent itself when its `channelId` names a thread

To reuse cached data, call `client.permissions.fetch(target, { preferCache: true })`. It takes each part from an enabled cache and fetches only what is missing, which is how `guards.requirePermissions` decides. Cached parts follow the gateway events applied so far and can come from different moments, so keep the default fresh read for the moment right before an action where a stale grant matters

To see what the bot can do in every channel, call [`permissions.fetchChannels`](/docs/api/js-ts/roles-and-permissions/#permissionhelpers-fetchchannels) with the bot's own ID. It reads the community once and calculates each channel locally, instead of reading again for every channel

```ts
import { ChannelType, permissionBits, type Client } from "@neontechspace/fluxerly"

export async function channelsWhereBotCanSend(client: Client, guildId: string) {
    const botId = client.users.getSelf()?.id
    if (botId === undefined) return []
    const result = await client.permissions.fetchChannels({ guildId, userId: botId })
    if (result.isErr()) throw result.error
    return result.value
        .filter(
            ({ channel, permissions }) =>
                (channel.type === ChannelType.Text ||
                    channel.type === ChannelType.Voice ||
                    channel.type === ChannelType.Announcement) &&
                permissionBits.hasAll(permissions, ["ViewChannel", "SendMessages"]),
        )
        .map(({ channel }) => channel.id)
}
```

These channel types accept ordinary messages, and their current permission bits allow sending. Forum and media channels need a new post instead

A timeout is how a bot mutes a member for a set time. A timed-out member keeps their permission bits, while Fluxer blocks sending messages, editing and publishing their own messages, reacting, uploading, typing, changing their own nickname, writing in threads and joining voice. The `client.members.timeoutState(member)` method returns `"active"`, `"none"` or `"unknown"`

A member without the `communicationDisabledUntil` field is `"unknown"`, and `members.fetch` always includes it. To show a permission to people, `permissionBits.label("ManageGuild")` gives Fluxer's own name for it, "Manage community". These are community-scope titles, and a channel's permission screen calls `ManageChannels` "Manage channel" and `ManageRoles` "Manage permissions"

<details>
<summary>What does a calculated permission not cover?</summary>

The [`permissions.calculate`](/docs/api/js-ts/roles-and-permissions/#permissionhelpers-calculate) method makes no request and reads no cache. Its result does not establish channel visibility, role hierarchy, multi-factor authentication requirements, application authorization or Fluxer's final decision

In a thread, the result also does not show whether the member can see a private thread, which Fluxer allows only to its members and to members who can manage threads, or whether the thread is archived or locked. For prefix commands, the `guards.requirePermissions` guard in the [commands guide](/docs/commands/) checks the same permission bits from cached or fetched data. Private-thread membership and archived or locked state need separate checks

</details>

## Change part of a channel overwrite

The `channels.setPermissionOverwrite` method replaces both bit sets of an overwrite. The `permissionBits.patchOverwrite` helper changes only the named permissions and keeps every other bit

```ts
import { permissionBits, type Client, type PermissionOverwrite } from "@neontechspace/fluxerly"

export async function quietRole(client: Client, channelId: string, roleId: string, current?: PermissionOverwrite) {
    const { allow, deny } = permissionBits.patchOverwrite(current, {
        deny: ["SendMessages", "AddReactions"],
        inherit: ["ViewChannel"],
    })
    return await client.channels.setPermissionOverwrite(channelId, { id: roleId, type: "role", allow, deny })
}
```

Pass the overwrite as read from the channel, or `undefined` when there is none. In the change, `allow` also stops denying, `deny` also stops allowing and `inherit` clears both. A permission in more than one list throws `HelperError`. A result with `allow` and `deny` both `0n` has no effect, so remove such an overwrite with `channels.removePermissionOverwrite`

## Check what Fluxer will refuse in an overwrite

Unless the bot has `Administrator`, an overwrite change can allow, or stop denying, only permissions the bot has in the channel. Fluxer refuses anything more with `missingPermissions`. The [`permissionBits.refusedGrants`](/docs/api/js-ts/roles-and-permissions/#permissionbits) helper returns the bits Fluxer would refuse, so the application can check a change before sending it. The [`channels`](/docs/api/js-ts/channels/#channels-setpermissionoverwrite) reference describes how each method applies the rule

```ts
import { permissionBits, type Client, type PermissionOverwrite } from "@neontechspace/fluxerly"

export async function allowTtsIfPossible(
    client: Client,
    guildId: string,
    channelId: string,
    roleId: string,
    current: PermissionOverwrite | undefined,
) {
    const botId = client.users.getSelf()?.id
    if (botId === undefined) return
    const held = await client.permissions.fetch({ guildId, userId: botId, channelId })
    if (held.isErr()) return held
    const { allow, deny } = permissionBits.patchOverwrite(current, { allow: ["SendTtsMessages"] })
    if (permissionBits.refusedGrants(current, { allow, deny }, held.value) !== 0n) return
    return await client.channels.setPermissionOverwrite(channelId, { id: roleId, type: "role", allow, deny })
}
```

## Find the channels a category change will rewrite

When a category's overwrites change, Fluxer copies the new overwrites to every child whose overwrites equal the category's old ones, with no way to opt out. The `permissionBits.sameOverwrites(first, second)` helper compares two lists as Fluxer does, so the application can find those children before the change

```ts
import { permissionBits, type GuildChannel } from "@neontechspace/fluxerly"

export function syncedChildren(category: GuildChannel, channels: readonly GuildChannel[]) {
    const overwrites = category.permissionOverwrites
    // Unknown until the category is read with its overwrites, such as through channels.fetch
    if (overwrites === undefined) return undefined
    return channels.filter(
        ({ parentId, permissionOverwrites }) =>
            parentId === category.id &&
            permissionOverwrites !== undefined &&
            permissionBits.sameOverwrites(permissionOverwrites, overwrites),
    )
}
```

## Let members choose roles

When `GuildFeatures.SelfAssignableRolesEnabled` is active, members can pick from sections in Fluxer. Read `guild.selfAssignableRoleSections` first. The [section update](/docs/api/js-ts/guilds-and-members/#guilds-setselfassignableroles) replaces the entire list, so keep every section that should remain. An empty list clears the configuration. The bot needs **Manage community** and **Manage roles**

Set `maxRoles` to 1 for a choice like a team color. Choosing another role in that section switches the member's selection. To restrict a section, set `requiredRoleIds` to the roles that qualify a member. Holding any one of them is enough to join. Members can leave even after losing that qualifying role

Keep managed roles and the everyone role out of the choices. Check the permissions each choice grants, including moderation powers. Fluxer checks the bot's role rank when adding a choice or widening access. In a test world, enable `GuildFeatures.SelfAssignableRoles` to configure the sections and `GuildFeatures.SelfAssignableRolesEnabled` to let members pick

The [addSelfRole](/docs/api/js-ts/guilds-and-members/#members-addselfrole) and [removeSelfRole](/docs/api/js-ts/guilds-and-members/#members-removeselfrole) methods change the bot's own roles. To grant a role to the person running a command, use the member operation below

### Preview a role menu before saving

Use `guilds.previewSelfAssignableRoles` to see which choices would disappear before sending a write. An `upsert` with no section ID adds a new section. Supplying an existing section ID replaces that section, so include its prerequisites to keep restrictions in place

```ts
import type { Client } from "@neontechspace/fluxerly"

export function previewTeamMenu(client: Client, guildId: string, red: string, blue: string) {
    return client.guilds.previewSelfAssignableRoles(guildId, {
        upsert: [{ content: "Pick one team", roles: [{ id: red }, { id: blue }], maxRoles: 1 }],
    })
}
```

Show the successful result’s `before` and `after` menus to the person approving the change. Review `removedSectionIds`, `removedRoleIds` and `changedRequirementSectionIds`. Fill or explicitly remove any `emptySectionIds` in a new preview. Deleting the last required role leaves the restriction in place until an editor changes it

After approval, pass the original result value to `client.guilds.applySelfAssignableRoles(preview)` once. The client checks the menu again and refuses a stale preview. Another editor can still make a change between that read and the write. After a lost response, fetch the guild again before deciding what to do

## Grant a configured opt-in role

Skip roles with `role.managed` set to true when choosing an opt-in role. Fluxer manages membership for these roles. The optional `role.tags?.botId` identifies the bot that owns the role

Call this helper from a command in a community that lets a member opt into a role. Take `roleId` from trusted application configuration, not from command text, and configure only roles that members may assign to themselves. Fluxer checks the [role hierarchy](/docs/glossary/#role-hierarchy) on the request: The bot's highest role must rank above the role, whichever member receives it

```ts
import type { Client, Message } from "@neontechspace/fluxerly"

export async function grantOptInRole(
    client: Client,
    message: Message,
    roleId: string,
) {
    if (message.author.isBot || !message.guildId) return
    return await client.members.addRole({ guildId: message.guildId, userId: message.author.id }, roleId)
}
```

Fluxer enforces the role hierarchy, management restrictions and the bot's `ManageRoles` permission on [`addRole`](/docs/api/js-ts/guilds-and-members/#members-addrole), so the command must inspect the returned Result and apply any additional access policy of the application

## Count members by role

Use one request to find unused roles without downloading the member list. The bot needs `ManageRoles`. The result includes a count for every role except `@everyone`

```ts
import { orThrow, type Client } from "@neontechspace/fluxerly"

export async function unusedRoleIds(client: Client, guildId: string) {
    const counts = orThrow(await client.roles.fetchMemberCounts(guildId))
    return Object.keys(counts).filter((roleId) => counts[roleId] === 0)
}
```

Fluxer can return counts up to 30 seconds old. Review the roles before removing any of them. The offline test world reads its current memberships immediately

## Give a role an icon

A role shows an image or a single Unicode emoji, never both. Setting one replaces the other, and null removes it

```ts
import { assets, orThrow, type Client, type RoleReference } from "@neontechspace/fluxerly"

export async function setRoleEmoji(client: Client, role: RoleReference) {
    return orThrow(await client.roles.edit(role, { unicodeEmoji: "🛡️" }))
}

export async function setRoleImage(client: Client, role: RoleReference, png: Buffer) {
    const updated = orThrow(await client.roles.edit(role, { icon: `data:image/png;base64,${png.toString("base64")}` }))
    return assets.roleIcon(updated)
}
```

Fluxer accepts a still image of at most 256 KiB and from 32 through 1024 pixels on each side. The bot needs `ManageRoles`, and its highest role must rank above the role

## Moderate members

A moderation command should also check the moderator who typed it, so a member cannot use the bot against someone who ranks above them. The `actorUserId` option of `fetchCanManage` checks that person instead of the bot

```ts
import type { Client, MemberReference } from "@neontechspace/fluxerly"

export async function banForOneDay(client: Client, target: MemberReference, moderatorId: string) {
    const [bot, moderator] = await Promise.all([
        client.members.fetchCanManage(target),
        client.members.fetchCanManage(target, { actorUserId: moderatorId }),
    ])
    if (bot.isErr()) return bot
    if (moderator.isErr()) return moderator
    if (!bot.value || !moderator.value) return

    return await client.members.ban(target, {
        durationMs: 24 * 60 * 60 * 1000,
        deleteMessagesMs: 60 * 60 * 1000,
    })
}
```

Omit `durationMs` for a permanent ban. Both durations are in milliseconds and must be whole seconds. Fluxer checks the bot's permissions, such as Ban Members, and the role hierarchy for each request

The SDK checks ban options before sending anything. An invalid option fails with a `GuildOperationError` whose `reason` is `input`, and its `inputValidation.path` names the field, such as `input.durationMs`. A [`duration` command argument](/docs/commands/#convert-arguments-before-execution) can be passed to `durationMs` unchanged when it sets `wholeSeconds: true`, `min: 60_000` and `max: 63_072_000_000`

The [`members.kick`](/docs/api/js-ts/guilds-and-members/#members-kick) and `members.timeout` methods take the same member reference. A timeout mutes a member in chat for a set time, while `members.setMute` mutes a member in voice, now or whenever they join. When a moderation command needs to change several member fields together in one atomic PATCH request (such as `nickname`, `roleIds`, `muted`, `deafened`, `channelId`, `connectionId`, `communicationDisabledUntil` and `timeoutReason`), call `client.members.edit(target, input, { auditReason })` instead of separate calls. Use `members.unban` and `members.fetchBans` to review and lift bans. In a prefix command, `guards.requirePermissions(["BanMembers"])` makes sure the person who typed the command also has that permission

<details>
<summary>Compare ranks from data already held</summary>

The `fetchCanManage` method fetches fresh community, member and role data for each check. When the application already holds that data, the `hierarchy` helpers compare it without a request: Call `hierarchy.canManage({ guild, actor, target, roles })` to check one member against another, and use `hierarchy.compare` or `hierarchy.isAbove` to order two roles. Like `fetchCanManage`, they check rank only, not permissions

For roles, `hierarchy.highestRole(member, roles)` returns a member's highest explicit role, and `hierarchy.canManageRole({ guild, actor, role, roles })` checks whether the actor outranks a role. Administrator does not bypass rank, so also check the `ManageRoles` permission for the permission half

The caches can supply that data. With `cache.roles` enabled, `roles.getAll(guildId)` returns a community's roles once the cache knows the list is complete, such as after its `guildCreate` or a `roles.fetchAll` while connected, and `undefined` otherwise. With `cache.members` enabled, `members.getSelf(guildId)` returns the bot's own member, which each `guildCreate` and `members.fetchSelf` stores

The member that Fluxer attaches to message, reaction and typing events refreshes the cache for any member who speaks, reacts or types, whichever `messageFields` the client selects, while a voice state's member is never stored because it can lag behind role edits

</details>

## Communities that require two-factor authentication

A community owner can require two-factor authentication ([MFA](/docs/glossary/#mfa)) for moderation. In such a community, only the owner and accounts with two-factor authentication enabled can use `Administrator`, `BanMembers`, `KickMembers`, `ManageChannels`, `ManageGuild`, `ManageMessages`, `ManageRoles`, `ManageThreads`, `ManageWebhooks` and `ModerateMembers`. That covers kicks, bans, timeouts, role changes, deleting other people's messages, moderating threads and changes to channels, webhooks and community settings

A bot cannot enable two-factor authentication itself. Its account follows the account that owns its application, so the bot can act in these communities only when that owner account has two-factor authentication enabled, or when the bot owns the community

Otherwise Fluxer refuses the request with HTTP 400 after confirming that the bot holds the permission. To tell this failure apart from other rejections, check `errors.apiCode(result.error) === "twoFactorRequired"`. The `errors.apiCode` function, imported with `errors` from the SDK, returns the name of Fluxer's error code, or `undefined` when the error carries no code that the SDK recognizes

Repeating the request fails the same way until the application owner enables two-factor authentication. A calculated permission from `permissions.calculate` or a passing `guards.requirePermissions` guard does not rule this out, because both read role permissions and not the community's requirement

To check a community in advance, read the [`mfaLevel`](/docs/api/js-ts/guilds-and-members/#guild-mfalevel) of the community from `guilds.fetch` or a `guildCreate` event. The value `GuildMfaLevels.Elevated` means the community has this requirement, and `GuildMfaLevels.None` means it does not. The SDK cannot see whether the application owner has two-factor authentication enabled, so an elevated level means a moderation request can fail, not that it will. Fluxer's API reference describes [MFA levels](https://docs.fluxer.com/http-api/guilds/#mfa-levels) and [elevated permissions](https://docs.fluxer.com/http-api/permissions/#elevated-permissions)

## Read audit records

Use `auditLogs.fetchPage` or the bounded `auditLogs.iterate` scan with `ViewAuditLog` permission. Recorded message-deletion durations are exposed in `options.deleteMessagesMs`, rounded to whole milliseconds. A duration that would overflow the safe integer range fails the REST page rather than returning partial entries. The same invalid duration in a gateway audit event follows the configured malformed-dispatch policy. Pass `userId`, `actionType` or both to narrow the records

Without a filter, Fluxer merges neighboring message deletions by one person in one channel into a single `MessageBulkDelete` record with a count. The merged record gets a new ID and no longer names the messages. Fluxer makes the same change itself about a minute after a deletion, so an unfiltered read only makes it happen sooner. Filter by `actionType` when a bot needs each deletion or a complete scan of them

## Manage stage channels

Stage channels (`ChannelType.Stage`) host moderated community talks with speakers and an audience. Every community supports stages unless its `features` include `GuildFeatures.StageChannelsDisabled`. In that case, stage requests fail with `stageChannelsUnavailable`. The deprecated `GuildFeatures.StageChannels` flag has no effect

The gateway always advertises stage support in `READY`. Before raising a hand, check `Permissions.RequestToSpeak` in the channel. Older self-hosted communities may lack that permission on the everyone role

- **Stage instances:** Use `client.stages` (`create`, `fetch`, `edit` and `delete`, which accepts `disconnectAll`) with `StagePrivacyLevel.GuildOnly` to manage live stages. Subscribe to `stageInstanceCreate`, `stageInstanceUpdate`, `stageInstanceDelete`, `stageCountsUpdate`, `stageVoiceStatesSync` and `voiceJoinQueued` to follow stage changes. Starting, editing or ending a stage requires a stage moderator (`Permissions.ModerateStage`, or `ManageChannels`, `MuteMembers` and `MoveMembers` together, or `Administrator`), while raising a hand to speak requires `Permissions.RequestToSpeak`. Both `RequestToSpeak` and `ModerateStage` apply only in stage channels (and categories) and are masked out on other channel types by `permissions.calculate`
- **Guild voice-state REST:** Read or update stage speaker and hand-raise state over HTTP with `client.voice.fetchSelfState`, `client.voice.updateSelfState`, `client.voice.fetchUserState` and `client.voice.updateUserState`. Inviting, promoting or moving speakers requires `Permissions.ModerateStage` or `Permissions.MuteMembers` in the stage channel

```ts
import { StagePrivacyLevel, type Client } from "@neontechspace/fluxerly"

export async function openStageAndJoin(client: Client, guildId: string, channelId: string) {
    const stage = await client.stages.create({
        channelId,
        topic: "Weekly community Q&A",
        privacyLevel: StagePrivacyLevel.GuildOnly,
    })
    if (stage.isErr()) return stage

    // The bot joins as a listener, and a media client that uses this first grant can only listen
    const joined = await client.voice.joinAndWait({ guildId, channelId, selfDeaf: true })
    if (joined.isErr()) return joined

    // Promote the bot to speaker or invite another member with updateUserState
    const [grant, promoted] = await Promise.all([
        client.waitFor("voiceServerUpdate", { filter: (update) => update.channelId === channelId, timeoutMs: 10_000 }),
        client.voice.updateSelfState(guildId, { channelId, suppress: false }),
    ])
    return promoted.isErr() ? promoted : grant
}
```

Promotion replaces the grant as long as the bot's media client has not connected, and the first grant then stops working, so the helper returns the new one. A bot whose media client is already connected keeps its connection and gets no new grant

## Voice controls versus a voice connection

Fluxerly covers voice **signaling, voice states, opt-in caching and stage APIs only**. It does **not** ship LiveKit audio or video transport. Bots needing live audio can pass the typed `VoiceServerUpdate` grant returned by `joinAndWait` or `voiceServerUpdate` straight to their own media client, while Fluxerly keeps signaling, shard routing, stage management and refusal handling typed and engine-agnostic

Fluxer is moving channels to its own voice system, and a grant for it needs another media client: One that speaks QUIC and DAVE version 2 instead of LiveKit's protocol. When the bot has one, pass `fluxerVoice: true` to `client.voice.joinAndWait` on the first join, since a connection that moves keeps what it was opened with, and check `fluxerVoice` on the returned grant, which is `true` for the new system and `false` for the older one. Any other join to a channel on the new system fails with reason `refused` and the `gatewayErrorCode` `VOICE_E2EE_REQUIRED`, and trying again does not help

A channel is on the new system while the voice states in it have `isFluxerVoice`. Fluxer can also start an empty channel there, for example in communities with `GuildFeatures.FluxerVoice`. When a voice server of the new system goes away, `voiceServerUpdate` delivers a grant with `fluxerVoice: true` and `endpoint: null`: Disconnect the media client and wait for the next grant

A grant that no media client uses expires after 30 seconds and counts toward the connection limit until then. On the older system nobody in the channel sees the bot before its media client has connected

Voice signaling works for both community voice channels and private (DM or group DM) calls through `client.voice`, alongside typed `voiceStateUpdate`, `voiceServerUpdate`, `voiceSignal` and opcode 12 `gatewayError` events while keeping `gateway.ignoredEvents: "auto"` active:

- **Join, move and leave:** Call `client.voice.join`, `client.voice.joinAndWait` or `client.voice.updateState` with a community `guildId` (routed to that community's shard) or `guildId: null` for a private call (routed on shard 0). All three accept optional opcode 4 fields (`selfMute`, `selfDeaf`, `selfVideo`, `selfStream`, `isMobile`, `viewerStreamKeys`, paired `latitude` and `longitude`, `p2p`, and `fluxerVoice`). Use `client.voice.leave(guildId)` to leave voice in one community, `client.voice.leaveCall(connectionId)` to leave one private call on shard 0, and `client.voice.disconnectAll({ shardId? })` to disconnect every voice connection on one shard or across all ready local shards
- **Unified voice states and narrowing:** `VoiceState.guildId` is `string | null` so one event covers both community channels and private calls. Narrow on `state.guildId !== null` (or use `GuildVoiceState`, returned by `getGuildStates`, `fetchSelfState`, `fetchUserState` and `stageVoiceStatesSync`) for community states and `CallVoiceState` (`guildId: null`) for private calls
- **Voice-state cache and regions:** Enable `cache: { voiceStates: true }` to inspect active community (`guildId:connectionId`) and private-call (`dm:connectionId`) voice connections without a request using `getState`, `getGuildStates`, `getChannelStates` and `getUserStates` on `client.voice` (pass `null` as `guildId` for private calls). Call `client.voice.getRegions()` to read the `RtcRegion[]` list advertised in READY, and use `members.move`, `members.disconnect`, `members.setMute`, `members.setDeaf` or `members.edit` for member moderation controls subject to Fluxer's permissions
- **Encryption and peer-to-peer fields:** Pass `gateway: { e2eeCapable: true }` in bot options so Fluxer includes `VoiceServerUpdate.e2eeKey` on grants for encrypted channels. Each voice state also reports `isE2eeCapable` (a client that supports encrypted call media), `isPeerToPeer` (for direct peer connections rather than a relay server, which bots cannot join) and `version`, Fluxer's counter for that participant's state. An omitted flag reads as `false`. Fluxer's server issues the key for that encryption, so it is not true end-to-end encryption

### Play soundboard sounds

A bot can list, add, edit and delete a community's soundboard sounds with `client.soundboard`, and play one in a voice channel. Fluxer switches the soundboard on for a whole instance or for single communities, and `soundboard` on the community's `guildCreate` and `guildUpdate` events tells whether it is on. While it is off, every method fails with HTTP 404

```ts
import type { Client } from "@neontechspace/fluxerly"

export async function playSoundByName(client: Client, guildId: string, channelId: string, name: string) {
    const listed = await client.soundboard.fetchAll(guildId)
    if (listed.isErr()) return listed
    const sound = listed.value.find((item) => item.available && item.name === name)
    if (!sound) return
    return await client.soundboard.play(channelId, sound)
}
```

- **Connection:** Sounds play only while everyone in the channel is on Fluxer's new voice system, so the bot has to join with `fluxerVoice: true` and its own media client for that system. Otherwise the call fails with HTTP 404. The bot cannot be muted, deafened or suppressed, so join with `selfDeaf: false`. Outside the channel the call fails with `userNotInVoice`, and while muted or deafened with `missingPermissions`
- **Pace:** Fluxer accepts four sounds at once from a bot and then one every 1.25 seconds, and eight in ten seconds from everyone in a channel together
- **Permissions:** Playing needs `Speak` and `UseSoundboard`, and a sound of another community also `UseExternalSounds`. Adding a sound needs `CreateExpressions`. Editing or deleting a sound that the bot did not add needs `ManageExpressions`
- **Files:** Fluxer takes MP3 and OGG files of at most 512 KiB and 5.2 seconds
- **Events:** Everyone connected gets `voiceChannelEffectSend` when a sound plays, and each app plays the audio itself. The `guildSoundboardSoundCreate`, `guildSoundboardSoundUpdate`, `guildSoundboardSoundDelete` and `guildSoundboardSoundsUpdate` events report changes to a community's sounds

While the soundboard is off, Fluxer accepts `UseSoundboard` and `UseExternalSounds` in a role or a channel overwrite but does not store them. Set them again once it is on, a denial as well, because Fluxer then gives both to everyone in communities that have not denied them

A `Connect` or `Speak` permission describes what Fluxer allows, and the bot's gateway `connect()` opens the gateway session rather than a media stream. See [voice signaling](/docs/api/js-ts/client-and-lifecycle/#voice) and [member voice controls](/docs/api/js-ts/guilds-and-members/#members-move) for the current operations

## Wire it up

In a `runBot` bot, the command context provides the `client` and the incoming message

```ts
import { guards, runBot } from "@neontechspace/fluxerly"

const optInRoleId = process.env.OPT_IN_ROLE_ID

await runBot({
    token: process.env.FLUXER_BOT_TOKEN,
    commands: {
        prefix: "!",
        commands: {
            notify: {
                description: "Join the announcements role",
                guard: guards.guildOnly(),
                execute: async ({ client, message, reply }) => {
                    if (!optInRoleId || !message.guildId) return reply("The opt-in role is not configured")
                    const member = { guildId: message.guildId, userId: message.author.id }
                    const added = await client.members.addRole(member, optInRoleId)
                    return added.isErr() ? added : reply("Role added")
                },
            },
        },
    },
})
```

Returning a failed Result from `execute` reports it with the command name, without stopping the bot. In a direct message, `guards.guildOnly()` denies `!notify`, and the router explains why, as `runBot` answers rejected commands by default
