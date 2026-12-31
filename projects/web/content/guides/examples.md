---
title: Example bots
navTitle: Examples
description: Try complete Fluxer bots for tickets, moderation, welcomes and reaction roles in the Playground. Download a project with its tests
search:
    - ticket system
    - complete Playground bots
    - download bot project with tests
---

Each example runs in a simulated community in the Playground without a token or a Fluxer account. Download the project to keep the code and run its tests locally. Only a live bot needs the settings listed below

Start with the [small bot](/docs/small-bot/) for a guided tour of commands, arguments, embeds, events, guards and cooldowns in one file

## Run an example

Scaffold any example straight into a ready-to-run folder with `fluxerly init` using `--example` (`starter`, `small-bot`, `moderation`, `reaction-roles`, `tickets` or `welcome`):

```sh
npx @neontechspace/fluxerly init my-bot --example moderation
```

Try the small bot in [JavaScript](/playground/#small-bot-js), [TypeScript](/playground/#small-bot) or [Effect](/playground/#small-bot-effect). Send `!ping`, then send `!greet Alex` twice to see the cooldown

After installing the project dependencies, run [`fluxerly simulate`](/docs/cli/#simulate-a-bot-offline-with-simulate) to try the same commands in a terminal. The local browser preview runs with [`fluxerly dev`](/docs/cli/)

To set up a project by hand instead, follow the [quick start](/docs/quick-start/) (a folder with `"type": "module"` in `package.json` and the SDK installed) and save the example as `bot.js`, or as `bot.ts` to keep the TypeScript version, which all supported Node.js releases run directly

Each example exports its settings as `bot` and starts a live connection only when Node.js runs the file directly. Its test imports those settings and runs the example without a token or a network, as [Testing a bot](/docs/testing/) shows

### Connect a live bot

Put the token and the example's other variables in a `.env` file, one `KEY=value` line each, and keep that file out of version control

```text
FLUXER_BOT_TOKEN=paste-the-token-here
WELCOME_CHANNEL_ID=123456789012345678
```

Start the bot with Node.js loading that file:

```command
{"kind":"run","command":"node --env-file=.env bot.js"}
```

A missing variable stops the bot at startup with an explanation. Channels, roles and messages are configured by their decimal [IDs](/docs/glossary/#id). The [deploying guide](/docs/deploying/) shows how to keep a bot running on a server

### Copy the required IDs

In Fluxer's desktop interface:

- Right-click the channel and choose **Copy channel ID**
- Right-click the target message and choose **Copy message ID**
- In the community's role settings, right-click the role and choose **Copy role ID**
- Right-click the ticket category and choose **Copy category ID**

Put each copied ID in its matching `.env` variable

### Give the bot its permissions

The invite in [Create a bot](/docs/create-a-bot/#3-invite-the-bot-to-a-community) grants only what the quick start needs. Each example below lists the permissions it needs, and without them its requests fail with a missing-permissions error

For a bot that is already in the community, edit the role Fluxer created for it, which has the application's name, and turn on the listed permissions in the community's role settings. For a bot that is not in the community yet, pass the listed names to the invite script instead, for example for the moderation example:

```ts
import { links, permissionBits } from "@neontechspace/fluxerly"

const applicationId = process.argv[2] ?? ""
const permissions = permissionBits.from([
    "ViewChannel",
    "SendMessages",
    "ReadMessageHistory",
    "ModerateMembers",
    "KickMembers",
    "BanMembers",
    "ManageMessages",
])
console.log(links.installation(applicationId, { permissions }))
```

Some examples also change roles or members. Fluxer allows that only when the bot's highest role ranks above them, so place the bot's role above those roles in the role settings

## Moderation commands

Try moderation in [JavaScript](/playground/#moderation-js), [TypeScript](/playground/#moderation) or [Effect](/playground/#moderation-effect). Switch between a moderator and a member to compare who can use `!clear`

- `!timeout @member 10m reason` stops a member from talking for 1 minute to 7 days
- `!kick @member reason` removes a member from the community
- `!ban @member reason` bans a member permanently
- `!tempban @member 7d reason` bans a member for 1 minute to 2 years
- `!clear 20` deletes up to 20 recent messages in the channel

Each reason is optional. Each command has a [guard](/docs/glossary/#guard) that checks the moderator's own permission. The `!timeout`, `!kick`, `!ban` and `!tempban` commands also check that both the moderator and the bot outrank the target member through `afterParse: guards.canManage("member")`. The ban commands also work on someone who already left the community. When a command fails, a [middleware](/docs/glossary/#middleware) function tells the moderator without showing error details in the channel

- Variables: `FLUXER_BOT_TOKEN`
- Bot permissions: `ViewChannel`, `SendMessages`, `ReadMessageHistory`, `ModerateMembers`, `KickMembers`, `BanMembers` and `ManageMessages`. The bot's highest role must also rank above the members it acts on
- Moderator permissions: `ModerateMembers` for `!timeout`, `KickMembers` for `!kick`, `BanMembers` for `!ban` and `!tempban`, and `ManageMessages` for `!clear`
- Two-factor authentication: In a community that requires it for moderation, every command fails with HTTP 400 unless the account that owns the bot's application has it enabled. See [communities that require two-factor authentication](/docs/guilds-and-permissions/#communities-that-require-two-factor-authentication)

```ts
{{example:moderation/bot.ts}}
```

<details>
<summary>Effect version</summary>

```ts
{{example:moderation/bot-effect.ts}}
```

</details>

The `!clear` command previews the exact messages first and then deletes only those. The reply reports how many deletions were requested, because Fluxer confirms each batch rather than each message. See [the source on GitHub](https://github.com/NeonTechSpace/Fluxerly.js/tree/main/projects/sdk/examples/moderation)

## Reaction roles

Try reaction roles in [JavaScript](/playground/#reaction-roles-js), [TypeScript](/playground/#reaction-roles) or [Effect](/playground/#reaction-roles-effect). Add and remove the check mark reaction to see the member's role change

Members react to one existing message to receive an opt-in role, and remove their reaction to give it back. At startup, the bot checks that it ranks above the role and adds the emoji to the message itself, so members can see which one to use

- Variables: `FLUXER_BOT_TOKEN`, `ROLE_CHANNEL_ID` and `ROLE_MESSAGE_ID` for the message, `ROLE_ID` for the role, and an optional `ROLE_EMOJI`, a Unicode emoji that defaults to ✅
- Bot permissions: `ViewChannel`, `ReadMessageHistory`, `AddReactions` and `ManageRoles`. The bot's highest role must rank above the configured role

```ts
{{example:reaction-roles/bot.ts}}
```

<details>
<summary>Effect version</summary>

```ts
{{example:reaction-roles/bot-effect.ts}}
```

</details>

Configure only a role that members may give themselves. The bot sees only reactions made while it runs, so a member who reacted while it was offline removes the reaction and adds it again. See [the source on GitHub](https://github.com/NeonTechSpace/Fluxerly.js/tree/main/projects/sdk/examples/reaction-roles) and [communities and permissions](/docs/guilds-and-permissions/) for more about role hierarchy

## Welcome messages

Try a welcome in [JavaScript](/playground/#welcome-js), [TypeScript](/playground/#welcome) or [Effect](/playground/#welcome-effect). Simulate a member joining to see the welcome card

The bot greets each new member in a configured channel with a mention and an embed, and can also give every new member a starter role. It ignores joins in other communities and joining bots

- Variables: `FLUXER_BOT_TOKEN`, `WELCOME_CHANNEL_ID`, and an optional `WELCOME_ROLE_ID` for the starter role
- Bot permissions: `ViewChannel`, `SendMessages` and `EmbedLinks` in the welcome channel, plus `ManageRoles` when `WELCOME_ROLE_ID` is set. The bot's highest role must then rank above the starter role

```ts
{{example:welcome/bot.ts}}
```

<details>
<summary>Effect version</summary>

```ts
{{example:welcome/bot-effect.ts}}
```

</details>

A welcome message that was sent but whose role grant failed stays posted, and the failure is logged. See [the source on GitHub](https://github.com/NeonTechSpace/Fluxerly.js/tree/main/projects/sdk/examples/welcome) and [events and collectors](/docs/events-and-collectors/) for more about member and community events

## Support tickets

Try tickets in [JavaScript](/playground/#tickets-js), [TypeScript](/playground/#tickets) or [Effect](/playground/#tickets-effect). Send `!ticket` as a member, switch to the new channel and send `!close`

[See a finished ticket in NeonFlux](https://neonflux.neontechspace.com/features/tickets/#sample)

A member sends `!ticket` to open a private channel visible to them, the staff role, the bot, the community owner and members with `Administrator`. Anyone in that channel sends `!close` to delete it. Each member has at most one open ticket, and a [cooldown](/docs/glossary/#cooldown) allows one `!ticket` per member per minute

- Variables: `FLUXER_BOT_TOKEN`, `TICKET_CATEGORY_ID` for the category that holds tickets, and `TICKET_STAFF_ROLE_ID` for the role that answers them
- Bot permissions: `ManageChannels` and `ManageRoles`, plus `ViewChannel`, `SendMessages` and `ReadMessageHistory` in the ticket category. Fluxer lets the bot grant only permissions it has itself

```ts
{{example:tickets/bot.ts}}
```

<details>
<summary>Effect version</summary>

```ts
{{example:tickets/bot-effect.ts}}
```

</details>

The bot reads its own user ID with `client.users.getSelf()`, which returns the account Fluxer reported when the bot connected, without a request. The `!close` command deletes only channels in the ticket category whose names start with `ticket-`. See [the source on GitHub](https://github.com/NeonTechSpace/Fluxerly.js/tree/main/projects/sdk/examples/tickets) and [commands](/docs/commands/) for more about guards and cooldowns
