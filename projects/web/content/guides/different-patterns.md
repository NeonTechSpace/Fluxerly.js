---
title: Patterns that work differently
navTitle: Patterns that work differently
description: Fluxerly's design choices for bot startup, events, prefix commands, plain data snapshots, explicit Results and opt-in caches
---

Fluxerly is designed around Fluxer's protocol, explicit data flow and zero-network testability. Several habits common in other bot code work differently here, and each section below shows the idiomatic Fluxerly call to write instead

## Start the bot with runBot

There is no `new Client()` and `client.login(token)`. Pass the token, events, commands, setup and teardown to `runBot({ token, ... })`. Keeping bot options in an exported `defineBot` call under `if (import.meta.main)` lets `createTestBot` import and test the bot without connecting or reading a token:

```ts
import { defineBot, runBot } from "@neontechspace/fluxerly"

export const bot = defineBot({
    events: {
        messageCreate: ({ message, reply }) => (message.content === "hi" ? reply("Hello") : undefined),
    },
})

if (import.meta.main) await runBot({ token: process.env.FLUXER_BOT_TOKEN, ...bot })
```

There is no single global `ready` event across all shards. Put pre-connect work in `setup` on `runBot`, handle per-shard `shardReady` (or read `client.gateway.getReadyInfo()`) for shard READY metadata, or watch `client.observeState` once every shard is connected, as [running code once connected](/docs/starter-lifetime/#run-code-once-the-bot-is-connected) shows. When the application needs direct control over startup, shutdown or REST-only scripts that never open a gateway connection, call `createClient({ token })` and then `client.run()`:

```ts
import { createClient, orThrow } from "@neontechspace/fluxerly"

const client = createClient({ token: process.env.FLUXER_BOT_TOKEN })
try {
    orThrow(await client.run())
} finally {
    await client.shutdown()
}
```

## Receive events without intents

Fluxer has no gateway intents, so nothing needs to be toggled in an application dashboard or passed as bitfields to receive events. Fluxer's own community permissions, channel visibility, shard ownership and subscriptions decide what arrives. The only opt-in event subscription is member presence updates for chosen users, which requires [`client.presence.setMembers`](/docs/api/js-ts/client-and-lifecycle/#presence-setmembers)

To avoid decoding events the bot never reads on busy deployments, register handlers before connecting and set `gateway: { ignoredEvents: "auto" }`. The SDK asks Fluxer at Identify time to omit unused event types while keeping any events required by enabled caches or handlers. Adding a `raw` event subscriber turns automatic filtering off so every dispatch arrives. See [events and the gateway](/docs/configuration/#events-and-the-gateway)

## Use prefix commands

There are no slash commands, button interactions or dialog callbacks. Commands are prefix messages such as `!ping` or `!ban @user 7d`, declared in the `commands` option of `runBot` or in a standalone router from `commands.create`:

```ts
import { runBot } from "@neontechspace/fluxerly"

await runBot({
    token: process.env.FLUXER_BOT_TOKEN,
    commands: {
        prefix: "!",
        commands: {
            ping: { description: "Check the bot", execute: ({ reply }) => reply("Pong!") },
        },
    },
})
```

The built-in router handles typed argument conversion, permission guards, cooldowns, nested command groups and generated `sendHelp()` pages from the same command map. For interactive confirmations or multi-page output without buttons, use command `confirm` and `paginate` helpers or `client.messages.collect` and `client.messages.collectReactions`, covered in [prefix commands](/docs/commands/) and [events and collectors](/docs/events-and-collectors/)

## Act through the client, not the message

Messages, channels, members and guilds are frozen plain data objects without methods, so `message.reply()`, `message.delete()` and `channel.send()` do not exist. Keeping payloads as plain snapshots prevents stale hidden client references and makes every network call explicit

Use the bound `reply` helper provided to a handler or command, or call `client.messages.send(channelId, content)` and the other namespaces on `client` directly. Rich payloads can also pass [`MessageBuilder`](/docs/api/js-ts/messagebuilder/) and [`EmbedBuilder`](/docs/api/js-ts/embedbuilder/) instances straight into `send`, `reply` and `edit`:

```ts
import type { Client, Message } from "@neontechspace/fluxerly"

export async function answerAndClean(client: Client, message: Message) {
    const sent = await client.messages.send(message.channelId, "Noted")
    if (sent.isErr()) return sent
    return client.messages.delete(message)
}
```

## Read the handler's context object

A `runBot` event handler receives one context object such as `({ message, reply })` (alongside `client`, `signal` and `context`), not the bare message payload:

```ts
import { runBot } from "@neontechspace/fluxerly"

await runBot({
    token: process.env.FLUXER_BOT_TOKEN,
    events: { messageCreate: ({ message, reply }) => (message.content === "hi" ? reply("Hello") : undefined) },
})
```

Low-level subscriptions registered through `client.on("messageCreate", (message, signal, context) => ...)` use positional arguments instead and do not bind a `reply` helper. In both forms, returning the Result of an SDK call lets the SDK route failures to `onError` or the structured log without wrapping every callback in manual logging

## Handle Results instead of try and catch

In the default JavaScript and TypeScript API, network and I/O calls return a [`ResultAsync`](/docs/glossary/#resultasync) that resolves to a [`Result`](/docs/glossary/#result) instead of throwing on expected Fluxer rejections such as HTTP 403 or timeouts. Check `isErr()` when handling a failure locally, call `orThrow` when a failure should abort the current function, or return the Result from a handler:

```ts
import { errors, type Client } from "@neontechspace/fluxerly"

export async function safeSend(client: Client, channelId: string, text: string) {
    const sent = await client.messages.send(channelId, text)
    if (sent.isOk()) return sent.value
    if (errors.status(sent.error) === 403) return undefined
    throw sent.error
}
```

Local misuse, such as an unknown option key or malformed ID, still throws `ConfigurationError` synchronously, and unexpected internal faults throw or reject with `SdkDefect`. See [reliability](/docs/reliability/) and the [typed Results feature overview](/results/) for retry rules and uncertain writes

## Keep caches opt-in and explicit

Fluxerly does not populate hidden global caches by default. Enable each category explicitly under `cache` (`guilds`, `channels`, `roles`, `members`, `users`, `directMessages`, `messages` or `voiceStates`) with explicit bounds

Method names always distinguish local memory from network I/O: `get` reads local cache synchronously and returns `undefined` when absent or disabled, `fetch` always sends a REST request to Fluxer, and `getOrFetch` checks the enabled cache first while coalescing concurrent cold fetches into one request. See [history and cache](/docs/history-and-cache/) and [cache configuration](/docs/configuration/#cache)

## Check isBot for bot authors

Bot accounts are identified by `message.author.isBot`. There is no `message.author.bot` property. A bot started with `runBot` skips bot-authored messages (including the bot's own replies) automatically unless `ignoreBots` is set to `false`, whereas a manual `client.on("messageCreate", ...)` listener receives bot messages as well and should check `if (message.author.isBot) return`

## Communities are guilds

Fluxer's interface calls servers communities, while Fluxer's HTTP API, gateway payloads and SDK identifiers name them guilds, as in `guildId`, `client.guilds`, `guildCreate`, `guildMemberAdd` and `guards.guildOnly()`. See [guilds and permissions](/docs/guilds-and-permissions/) and the [glossary entry for guild](/docs/glossary/#guild)
