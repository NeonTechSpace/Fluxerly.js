---
title: Structure a multi-file bot
navTitle: Multi-file bot
description: Split commands, groups, events, shared cooldowns, teardown and offline tests cleanly across modules
search:
    - project structure
    - split commands
    - folder layout
    - command groups
---

A single `bot.ts` file works well for starters and focused utilities. As a bot grows to several command groups, background listeners and external handles such as a database pool, splitting modules keeps each feature readable while preserving one exported `defineBot` configuration that `runBot`, `createTestBot` and `fluxerly simulate` can all run unchanged

## Organize the project layout

Keep command registration, event handlers and bot assembly separate from the process entry point that reads `FLUXER_BOT_TOKEN`:

```text
my-bot/
├── package.json
├── tsconfig.json
├── src/
│   ├── index.ts
│   ├── bot.ts
│   ├── commands/
│   │   ├── general.ts
│   │   └── admin.ts
│   └── events/
│       └── welcome.ts
└── tests/
    └── bot.test.ts
```

Because `src/bot.ts` exports the bot options without starting a connection, both tests and the local simulator can import it directly without setting a token. The code blocks below use flat filenames in one folder so each snippet can be copied directly, and matching imports adjust to `./commands/admin.ts` or `./events/welcome.ts` when placed under `src/`

## Split commands and groups

Each command file exports a function that adds its commands or groups to a `PrefixCommandRouter` and returns the updated router. Routers are immutable, so always return the result of `register`, `registerMany` and `registerGroup`

Put general commands in `general-commands.ts` (or `src/commands/general.ts`):

```ts
// general-commands.ts
import type { PrefixCommandRouter } from "@neontechspace/fluxerly"

export function registerGeneralCommands(router: PrefixCommandRouter): PrefixCommandRouter {
    return router.registerMany({
        ping: {
            description: "Check that the bot replies",
            execute: ({ reply }) => reply("Pong!"),
        },
        help: {
            description: "List commands and groups",
            execute: ({ sendHelp }) => sendHelp(),
        },
    })
}
```

Put grouped moderation or administration commands in `admin-commands.ts` (or `src/commands/admin.ts`). Group guards run from the outermost group inward before each command's own guard, and group cooldowns run outermost inward after guards and argument conversion before the command's cooldown, while `router.groups` stays plain metadata for help pages:

```ts
// admin-commands.ts
import { guards, type PrefixCommandRouter } from "@neontechspace/fluxerly"

export function registerAdminCommands(router: PrefixCommandRouter): PrefixCommandRouter {
    return router
        .registerGroup({
            name: "admin",
            description: "Community administration commands",
            guard: [guards.guildOnly(), guards.requirePermissions(["ManageGuild"])],
            cooldown: { durationMs: 5_000, per: "user" },
        })
        .registerMany(
            {
                status: {
                    description: "Report shard and cache diagnostics",
                    execute: ({ client, reply }) => {
                        const info = client.diagnostics()
                        return reply(`Shards: ${info.shards.length}, queued events: ${info.events.queuedEvents}`)
                    },
                },
                purge: {
                    description: "Remove recent messages in this channel",
                    guard: guards.requirePermissions(["ManageMessages"]),
                    arguments: {
                        count: { type: "integer", min: 1, max: 100, default: 10 },
                    },
                    execute: ({ values, reply }) => reply(`Scheduled purge of ${values.count} messages`),
                },
            },
            { group: ["admin"] },
        )
}
```

Sending `!admin purge 5` checks the `admin` group's `guildOnly` and `ManageGuild` guards first, then the `purge` command's `ManageMessages` guard, parses `count`, and reserves the `admin` group's cooldown before `execute` runs

To share one cooldown backing store across every group and command (for example a shared `commands.memoryCooldowns({ maxEntries: 50_000 })` instance or a Redis-backed store), pass `cooldownStore` at the router level in `bot.ts`. Every group and command inherits that store unless an ancestor group or the command sets its own `cooldown.store`

## Separate event handlers

Keep event logic in dedicated modules so handlers stay easy to test and share dependencies cleanly. Save this as `welcome-events.ts` (or `src/events/welcome.ts`):

```ts
// welcome-events.ts
import type { BotEventHandler } from "@neontechspace/fluxerly"

export function createWelcomeHandler(channelId: string | undefined): BotEventHandler<"guildMemberAdd"> {
    return ({ client, event, signal }) => {
        if (!channelId || !event.user || event.user.isBot) return undefined
        return client.messages.send(channelId, `Welcome to the community, ${event.user.username}!`, { signal })
    }
}
```

Passing the handler's `signal` ensures a draining shutdown or closed subscription cancels unfinished sends cleanly

## Wire defineBot, setup and teardown

Assemble the router, event handlers, startup `setup` and cleanup `teardown` in `bot.ts`. Pass a callback to `commands.commands` to register split modules onto the router created by `runBot`

```ts
// bot.ts
import { commands, defineBot } from "@neontechspace/fluxerly"
import { registerAdminCommands } from "./admin-commands.ts"
import { registerGeneralCommands } from "./general-commands.ts"
import { createWelcomeHandler } from "./welcome-events.ts"

export interface AppResources {
    connect(): Promise<void>
    close(): Promise<void>
}

export function createBotOptions(resources?: AppResources) {
    const cooldownStore = commands.memoryCooldowns({ maxEntries: 50_000 })

    return defineBot({
        cache: {
            guilds: true,
            roles: true,
            channels: true,
            members: { maxEntries: 5_000 },
        },
        commands: {
            prefix: "!",
            cooldownStore,
            commands: (router) => registerAdminCommands(registerGeneralCommands(router)),
        },
        events: {
            guildMemberAdd: createWelcomeHandler(process.env.WELCOME_CHANNEL_ID),
        },
        setup: async () => {
            await resources?.connect()
        },
        teardown: async () => {
            await resources?.close()
        },
    })
}

export const bot = createBotOptions()
```

The `teardown` callback runs once after client shutdown completes (draining for up to `drainMs` on a requested stop) whenever a client was created, even when `setup` or `client.run` failed or stopped on a signal. Use it to close database pools, flush telemetry or release file handles after every active handler has finished or cancelled

Keep `index.ts` minimal so running it starts the bot while tests import `bot.ts`:

```ts
// index.ts
import { runBot } from "@neontechspace/fluxerly"
import { bot } from "./bot.ts"

if (import.meta.main) await runBot({ token: process.env.FLUXER_BOT_TOKEN, ...bot })
```

## Test and simulate the assembled bot offline

Attach a seeded `TestWorld` in `bot.test.ts` to verify group guards, personas, commands and teardown without a token or network:

```ts
// bot.test.ts
import assert from "node:assert/strict"
import { test } from "node:test"
import { createTestBot, createTestWorld } from "@neontechspace/fluxerly/testing"
import { createBotOptions } from "./bot.ts"

test("admin group enforces ManageGuild and allows owner persona", async (t) => {
    const world = createTestWorld()
    const testBot = createTestBot({ ...createBotOptions(), world })
    t.after(() => testBot.shutdown())
    await testBot.ready()

    const denied = await testBot.say("!admin status", { persona: "member" })
    assert.deepEqual(testBot.failures(), [])
    assert.match(denied[0]?.content ?? "", /Manage community/i)

    const allowed = await testBot.say("!admin status", { persona: "owner" })
    assert.deepEqual(testBot.failures(), [])
    assert.match(allowed[0]?.content ?? "", /^Shards: 1/)
})
```

Run the test suite with a timeout and forced exit so an unsettled wait fails promptly:

```sh
node --test --test-timeout=10000 --test-force-exit
```

Check setup and [invite permissions](/docs/cli/#build-an-installation-url-with-invite) across the bot's local imports before running it. Use `src/bot.ts` for the nested layout

```command
{"kind":"exec","command":"fluxerly audit bot.ts"}
```

To try the same multi-file bot in a terminal without connecting to Fluxer, launch the offline simulator

```sh
npx --no fluxerly simulate bot.ts
```

Inside the simulator, switch actors with `:persona`, send messages such as `!admin purge 5`, trigger reactions with `:react last ✅` and inject retries with `:fault 429`. Save the recorded session as a standalone `node:test` file with `:export tests/session.test.ts`, and see [testing a bot](/docs/testing/) and [use the Fluxerly CLI](/docs/cli/) for every control
