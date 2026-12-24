---
title: Test a bot without Fluxer
navTitle: Testing a bot
description: Use createTestWorld to test a bot offline without administrator access. Compare attempted sends with confirmed replies
search:
    - offline testing
    - non-admin test world
    - confirmed deliveries
    - confirmed replies
---

The `@neontechspace/fluxerly/testing` entry point creates a real client connected to an in-memory Fluxer. A test sends the bot a fake message or event and checks the requests the bot made. No token, network or Fluxer account is needed, and the events pass through the SDK's own decoding, [caches](/docs/glossary/#cache) and [handlers](/docs/glossary/#handler). See the [offline testing feature overview](/testing/) for a tour of fixtures, worlds and manual clocks

## Share the bot's options with its tests

A bot started with [`runBot`](/docs/starter-lifetime/) is tested with `createTestBot`, which takes the same options. It covers handlers, commands, setup and teardown but not `runBot`'s supervision, so a stopped subscription, such as one set to `overflow: "stop"` whose queue fills, does not stop the test bot. The Effect test bot has the same limit. Test `runBot`'s terminal failures and process-signal handling separately, and call `testBot.client.shutdown({ drainMs })` to test a drain

The bot file that `fluxerly init` writes, shown in the [quick start](/docs/quick-start/), exports those options without the token as `bot` and starts the bot only when Node.js runs the file:

```js playground
{{starter:bot.js}}
```

A test imports `bot` from this file, so the bot and its tests run the same events, commands and setup. The `defineBot` function returns the options unchanged and keeps the types of command arguments, which an object annotated with `BotOptions` loses. A larger bot can keep its options in a module of their own instead, such as `bot-options.ts`, which both the bot file and the tests import

## Write a first test

This test uses `node:test`, the test runner built into Node.js, so nothing else needs installing. A project from `fluxerly init` already has a similar test as `bot.test.js`, or `bot.test.ts` for TypeScript, and runs it with `npm test`, `pnpm test` or `bun run test`

```ts playground
import assert from "node:assert/strict"
import { test } from "node:test"
import { defineBot } from "@neontechspace/fluxerly"
import { createTestBot } from "@neontechspace/fluxerly/testing"

// In a project, import bot from ./bot.ts. It is repeated here so the example runs on its own
const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            ping: {
                description: "Check that the bot replies",
                execute: ({ reply }) => reply("Pong!"),
            },
        },
    },
})

test("!ping replies Pong!", async (t) => {
    const testBot = createTestBot(bot)
    t.after(() => testBot.shutdown())
    await testBot.ready()

    const replies = await testBot.say("!ping")
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(
        replies.map((message) => message.content),
        ["Pong!"],
    )
})

test("other messages get no reply", async (t) => {
    const testBot = createTestBot(bot)
    t.after(() => testBot.shutdown())
    await testBot.ready()

    assert.deepEqual(await testBot.say("hello"), [])
})

test("a command that throws is reported", async (t) => {
    const testBot = createTestBot({
        commands: {
            prefix: "!",
            commands: {
                broken: {
                    execute: () => {
                        throw new Error("Not implemented yet")
                    },
                },
            },
        },
    })
    t.after(() => testBot.shutdown())
    await testBot.ready()
    testBot.emit("MESSAGE_CREATE", testBot.fixtures.message({ content: "!broken" }))

    await testBot.idle()
    assert.deepEqual(
        testBot.failures().map((record) => record.code),
        ["commands.failed"],
    )
})
```

Run every test file in the project:

```sh
node --test --test-timeout=10000 --test-force-exit
```

Node.js finds test files such as `bot.test.js` and `bot.test.ts` and runs TypeScript directly

## What the test does

1. The `createTestBot` call creates a test client and registers the bot's events and commands on it, as `runBot` would. The unset token falls back to a test token, and `processSignals` is ignored. The `t.after` hook shuts the client down when the test ends, even after a failed assertion
2. The `ready()` call runs the bot's `setup`, if it has one, connects to the fake gateway and waits for READY
3. The `say` call sends a message from a fake user, waits for the bot to finish and returns confirmed replies. The fake Fluxer API answers message sends automatically
4. The test checks for failures before comparing replies. An empty list alone can also mean the bot tried to reply and failed. Check `failures()` for unhandled failures and any `onError` hook for failures it handled

When a command should fail, check the expected entry in `failures()` as the third test does. Unchecked failures cause `shutdown()` to reject

For other events, the `emit` call delivers a Fluxer event built by `fixtures`, and `idle()` waits until the bot has stopped working, as the third test shows. An attached world remembers the messages, members and reactions from these events, so later requests see them

To control how the fake Fluxer API answers a request, `rest.respond` registers a response and returns a route whose `next()` waits for the next request it answers. These waits have no deadline unless `timeoutMs` is passed, as in `bot.idle({ timeoutMs: 2_000 })`, so run tests with `node --test --test-timeout=10000 --test-force-exit` to fail a bot that never settles. Without `--test-force-exit`, Node.js reports the timeout but the process keeps running

<details>
<summary>Use fake timers in a test</summary>

A `timeoutMs` on `next()`, `idle()` or `say` uses real timers, so faking the global timers does not change it. The SDK runs its work on `setImmediate`, so fake timers must leave `setImmediate` real, as in Vitest's `vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })`. When `setImmediate` is faked, no handler can run, and `idle()` rejects with `ConfigurationError` instead of settling

Fake timers do not advance the SDK's own clock on Node.js, so a `client.schedule` delay still takes real time. Use the manual test clock from [Test work that waits](/docs/testing/#test-work-that-waits) instead. Native Effect tests can use `TestClock`, as the [Effect testing guide](/docs/effect-application-testing/) shows

</details>

The third test passes its own options with a command that throws. Without an `onError` hook (see [handle failures in one place](/docs/logging/#handle-failures-in-one-place)), the failure is logged as `commands.failed`. The `failures()` method returns such unhandled failures and marks them as expected. When a handler or command throws or returns a failed Result without `onError` and the test never reads the failure from `failures()`, shutdown rejects with `UnhandledTestFailuresError`, so a broken handler fails the test even without an assertion

<details>
<summary>Requests without a registered response</summary>

A message send or edit that matches no `rest.respond` route receives the sent message back, as if Fluxer accepted it. Any other request without a route receives a 404 shaped like Fluxer's, and `logs()` gains a `testing.unmatchedRequest` Warn record. When a command returns a request that fails this way, the failure is logged as `commands.failed` and counts like a thrown error. The `failures()` method returns it, and shutdown rejects unless the test read it

</details>

## Test work that waits

A test client runs the SDK's timers on real time, so a reminder set for ten minutes takes ten minutes. With `clock: "manual"`, they follow a test clock that starts at 0 and moves only when the test calls `advance(ms)`

```ts playground
import assert from "node:assert/strict"
import { test } from "node:test"
import { defineBot } from "@neontechspace/fluxerly"
import { createTestBot } from "@neontechspace/fluxerly/testing"

const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            remind: {
                description: "Repeat a note after a delay",
                arguments: {
                    delay: { type: "duration", min: 1_000, max: 3_600_000 },
                    note: { type: "text", rest: true },
                },
                execute: ({ client, message, values, reply }) => {
                    client.schedule((signal) => client.messages.reply(message, values.note, { signal }), {
                        delayMs: values.delay,
                    })
                    return reply("Reminder set")
                },
            },
        },
    },
})

test("!remind replies with the note once its delay has passed", async (t) => {
    const testBot = createTestBot({ ...bot, clock: "manual" })
    t.after(() => testBot.shutdown())
    await testBot.ready()

    const replies = await testBot.say("!remind 10m stretch")
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(
        replies.map((message) => message.content),
        ["Reminder set"],
    )

    await testBot.advance(10 * 60_000)
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(
        testBot.requests().map((request) => (request.body as { content?: unknown }).content),
        ["Reminder set", "stretch"],
    )
})
```

The `advance` call stops at each SDK deadline on the way and runs the work due there, so an interval task advanced by three intervals runs three times. Before moving on, it waits for bot code that awaits its own database, files or timers, as `idle()` does

The test clock also drives member timeouts, `waitFor` and collector timeouts, cooldowns in the command router's own store, cache expiry, request pacing and the heartbeat. A cooldown store passed to a command, such as `commands.memoryCooldowns()`, keeps real time, and so do `Date.now()` and timers in the bot's own code and the `timeoutMs` of `next()`, `idle()` and `say`. A bot with more than one shard or automatic sharding cannot use the manual clock

A command that waits on the test clock, such as one that awaits `waitFor`, finishes only once the clock moves. The `say` call then resolves with what the bot sent before it started waiting, and `advance` lets the command finish:

```ts playground
import assert from "node:assert/strict"
import { test } from "node:test"
import { defineBot } from "@neontechspace/fluxerly"
import { createTestBot } from "@neontechspace/fluxerly/testing"

const quiz = defineBot({
    commands: {
        prefix: "!",
        commands: {
            quiz: {
                description: "Wait 30 seconds for an answer",
                execute: async ({ client, reply }) => {
                    const answer = await client.waitFor("messageCreate", { timeoutMs: 30_000 })
                    return reply(answer.isErr() ? "Time is up" : "Answered")
                },
            },
        },
    },
})

test("!quiz gives up after 30 seconds", async (t) => {
    const testBot = createTestBot({ ...quiz, clock: "manual" })
    t.after(() => testBot.shutdown())
    await testBot.ready()

    assert.deepEqual(await testBot.say("!quiz"), [])
    await testBot.advance(30_000)
    assert.deepEqual(
        testBot.requests().map((request) => (request.body as { content?: unknown }).content),
        ["Time is up"],
    )
})
```

## Test handlers registered with client.on

Code that registers handlers on a client with `client.on`, instead of through `runBot`, is tested with `createTestClient`. It creates the same test client without bot options. Unlike `runBot` handlers, `client.on` handlers receive the event itself and have no `reply`, so they send through client methods

```ts playground
import assert from "node:assert/strict"
import { test } from "node:test"
import type { Client } from "@neontechspace/fluxerly"
import { createTestClient } from "@neontechspace/fluxerly/testing"

// The application passes its own client and welcome channel
export function installWelcome(client: Client, channelId: string) {
    return client.on("guildMemberAdd", (member) => client.messages.send(channelId, `Welcome, ${member.userId}!`))
}

test("new members are welcomed", async (t) => {
    const bot = createTestClient()
    t.after(() => bot.shutdown())
    const sent = bot.rest.respond("POST /channels/:id/messages", { body: bot.fixtures.message() })
    installWelcome(bot.client, bot.fixtures.ids.channel)

    await bot.ready()
    bot.emit("GUILD_MEMBER_ADD", bot.fixtures.member())

    const request = await sent.next()
    assert.match(String((request.body as { content?: unknown }).content), /^Welcome/)
})
```

## Match gateway event filtering

The test gateway keeps the `gateway.ignoredEvents` list sent at Identify. An `emit` call throws `ConfigurationError` instead of delivering a dispatch Fluxer would suppress, and the rejected dispatch consumes no sequence number. This catches tests that would pass only because the fake gateway delivered an event the real bot cannot receive

With `gateway.ignoredEvents: "auto"`, register handlers and waits before `ready()` so Identify sees them. Collectors need a connected client, so start them after `ready()`, and register a `messageCreate` handler before `ready()` when a test collects messages. A bot's handlers, commands and setup registrations are already installed at that point. A late registration cannot undo the current session's filtering, and Resume keeps that list. A new Identify recomputes automatic filtering. For an explicit list, remove the source dispatch type from the options before creating the client, or use `gateway.ignoredEvents: []` to disable suppression

Suppressed `MESSAGE_CREATE` still arrives for a direct bot mention, `@here` or `@everyone`, but not merely for a role mention, an unmentioned direct message or the bot's own message. Reaction batches use their source event's filter: Ignoring `MESSAGE_REACTION_ADD` prevents `MESSAGE_REACTION_ADD_MANY`, while ignoring `MESSAGE_REACTION_ADD_MANY` alone does not. Under automatic filtering, a `messageReactionAddMany` handler retains that source dispatch

## Seed a stateful community with createTestWorld

Pass `world: true` or a `TestWorld` created with `createTestWorld(options?)` to `createTestBot` or `createTestClient` when a test needs realistic community reads, role hierarchy checks, message storage and reactions without registering individual `rest.respond` routes by hand

Permission and role hierarchy checks now run by default. The bot starts with access to ordinary messages, reactions, embeds, attachments and polls. When upgrading tests that manage roles or channels, grant the permissions the bot needs through `botPermissions` and set `botPosition` above the roles it must manage. Reserve `createTestWorld({ botPermissions: Permissions.Administrator })` for tests that specifically need administrator access

A `TestWorld` seeds four built-in personas (`owner`, `moderator`, `member` and `dm`). Use `member` to test ordinary access, then switch to `moderator` to test a staff action

```ts
import assert from "node:assert/strict"
import { test } from "node:test"
import { defineBot, guards } from "@neontechspace/fluxerly"
import { createTestBot, createTestWorld } from "@neontechspace/fluxerly/testing"

const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            approve: {
                guard: guards.requirePermissions(["ManageMessages"]),
                execute: ({ reply }) => reply("Approved"),
            },
        },
    },
    events: {
        messageReactionAdd: ({ client, event }) => {
            if (event.emoji.name === "✅") return client.messages.send(event.channelId, "Confirmed")
            return undefined
        },
    },
})

test("personas and reactions run against one seeded world", async (t) => {
    const world = createTestWorld()
    const testBot = createTestBot({ ...bot, world })
    t.after(() => testBot.shutdown())
    await testBot.ready()

    const memberReplies = await testBot.say("!approve", { persona: "member" })
    assert.deepEqual(testBot.failures(), [])
    assert.ok(!memberReplies.some((message) => message.content === "Approved"))

    const modReplies = await testBot.say("!approve", { persona: "moderator" })
    assert.deepEqual(testBot.failures(), [])
    assert.equal(modReplies[0]?.content, "Approved")

    await testBot.react(modReplies[0]!, "✅", { action: "add", persona: "member" })
    assert.deepEqual(testBot.failures(), [])
})
```

Both `say` and `react` require an attached world when `persona` is passed. Explicit overrides replace the persona defaults: `options.message` on `say`, and `userId`, `channelId`, `guildId` and `member` on `react`. Pass `{ action: "remove" }` to `react` to emit a `MESSAGE_REACTION_REMOVE` dispatch instead of adding a reaction

A `TestWorld` models a full in-memory Fluxer server across one or more communities:

- Multi-guild and channel state: Pass `guilds` to `createTestWorld` or call `world.addGuild()` to add extra communities, inspect per-guild state with `world.getGuild(guildId)`, and seed active `threads`, direct-message channels (`dmChannel`, `dmChannels`), channel `overwrites`, `bans`, `messages` and custom `personas`
- Fluxer's own errors: A channel hidden from the bot returns `UNKNOWN_CHANNEL`, a deleted message returns `UNKNOWN_MESSAGE` and a timed-out bot gets `COMMUNICATION_DISABLED`. Locked and archived threads, forum tags, permission overwrites and category permissions follow Fluxer's rules too, so error handling can be tested without `rest.respond`
- Messages as Fluxer returns them: Replies, forwards, attachments, reactions and mentions read the same from a send, a fetch, history and events. With a world attached, `say("<@id> help")` fills in mentions from the text. An edit changes only the fields it names
- Access checks: Inspect `world.permissionsFor("member", channelId)` after a change. Check both `Permissions.ViewChannel` and `Permissions.SendMessages` before assuming the member can post. A hidden channel can retain the send permission. The `world.enforcePermissions` flag shows whether the world enforces permissions. Rate limits and slow mode are not simulated. Custom `rest.respond` handlers can bypass world checks and state changes
- Declared capability checks: Pass `enforceCapabilities: { permissions, mode: "reject" }` (or `mode: "record"`) to flag any REST write whose required Fluxer permission is missing from the bot's declared bitmask (for example from [`defineCapabilities`](/docs/production-patterns/#declare-capabilities-and-audit-guilds-with-preflight)) and inspect violations through `world.capabilityViolations()`
- Gateway sync and snapshots: Enable `syncGateway: true` to emit `GUILD_CREATE` after `ready()` and dispatch matching gateway events when stateful REST routes mutate channels, members or messages. Call `world.snapshot()` for a deep frozen snapshot of guilds, roles, channels, threads, members, messages, pins, reactions, bans, webhooks, synthetic `auditLogs` and capability violations

### Test a poll

After the bot [sends a poll](/docs/messages/#run-a-poll), call `world.vote(message.id, [1], { persona: "member" })`. Each call replaces that person's choices. Pass `[2]` to switch answers, `[1, 2]` for both on a multiple-choice poll or `[]` to withdraw

Check the member's choices with `world.pollVotes(message.id, "member")`. Anonymous polls and polls with hidden counts return `undefined`. Use `messages.fetchPollVoters(message, 1)` to check which voters the bot can see

With `syncGateway: true`, wait for `idle()` after voting before checking handlers. Otherwise pass the returned changes to `replay()` to deliver them. The bot sees the total on a fresh message fetch, even when individual counts are hidden. Close the poll with `messages.endPoll(message)` to finalize the counts immediately

### Test webhooks

The world keeps webhooks as Fluxer does. The bot creates, lists, moves and deletes them with `client.webhooks`, which needs `ManageWebhooks` in the webhook's channel. To start with existing ones, pass `webhooks` to `createTestWorld` and read them back from `world.webhooks`

A [webhook client](/docs/webhooks-and-oauth/#send-through-a-configured-webhook) opens its own connection to Fluxer. Pass it the test client's `transport`, so its requests reach the world instead. This example checks that a log bot repeats deployment messages from a webhook

```ts
import assert from "node:assert/strict"
import { test } from "node:test"
import { createWebhookClient, defineBot } from "@neontechspace/fluxerly"
import { createTestBot, createTestWorld } from "@neontechspace/fluxerly/testing"

const bot = defineBot({
    ignoreBots: false,
    events: {
        messageCreate: ({ message, reply }) =>
            message.webhookId === undefined ? undefined : reply(`Logged ${message.author.username}`),
    },
})

test("the bot logs what a webhook posts", async (t) => {
    const world = createTestWorld({ syncGateway: true, webhooks: [{ id: "900", name: "Deployments" }] })
    const testBot = createTestBot({ ...bot, world })
    t.after(() => testBot.shutdown())
    await testBot.ready()

    const token = world.webhooks.get("900")!.token!
    const webhook = createWebhookClient({ id: "900", token, transport: testBot.transport })
    t.after(() => webhook.shutdown())
    const sent = await webhook.send("Version 2 is live")
    assert.ok(sent.isOk())
    await testBot.idle()

    assert.deepEqual(testBot.failures(), [])
    assert.ok([...world.messages.values()].some((message) => message.content === "Logged Deployments"))
})
```

With `syncGateway: true`, the bot receives webhook messages as events. Webhooks count as bots, so `runBot` handlers skip them unless `ignoreBots` is `false`. Without gateway sync, the messages still appear in history and fetches

An Edge webhook client takes the function itself: `createEdgeWebhookClient({ id, token, fetch: testBot.transport.fetch })`. Webhook tokens in a test are made up from the fixture IDs and open nothing on Fluxer. A replaced avatar gets a made-up hash, because no image is downloaded, and following an announcement channel is not simulated

### Assert full turns with bot.turn()

Use `testBot.turn(content, options?)` to check the incoming `message`, confirmed `replies` and other changes together. The result groups `edits`, `deletions`, `reactions`, `roleChanges`, `channelEdits`, `bans` and `kicks` for that turn

```ts
import assert from "node:assert/strict"
import { test } from "node:test"
import { Permissions, defineBot } from "@neontechspace/fluxerly"
import { createTestBot, createTestWorld } from "@neontechspace/fluxerly/testing"

const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            verify: {
                execute: async ({ client, message, reply }) => {
                    const roles = message.guildId ? await client.roles.fetchAll(message.guildId) : undefined
                    if (roles?.isOk()) {
                        const verified = roles.value.find((entry) => entry.name === "Verified")
                        if (verified && message.guildId) {
                            await client.members.addRole({ guildId: message.guildId, userId: message.author.id }, verified.id)
                        }
                    }
                    const sent = await reply("Verified")
                    if (sent.isOk()) await client.messages.addReaction(sent.value, "✅")
                    return sent
                },
            },
        },
    },
})

test("turn records replies, reactions, role changes and world state", async (t) => {
    const permissions =
        Permissions.ViewChannel |
        Permissions.SendMessages |
        Permissions.AddReactions |
        Permissions.ManageRoles
    const world = createTestWorld({
        botPermissions: permissions,
        roles: [{ name: "Verified", position: 1 }],
        enforceCapabilities: { permissions, mode: "reject" },
    })

    const testBot = createTestBot({ ...bot, world })
    t.after(() => testBot.shutdown())
    await testBot.ready()

    const turn = await testBot.turn("!verify", { persona: "member" })
    assert.deepEqual(testBot.failures(), [])
    assert.equal(turn.replies[0]?.content, "Verified")
    assert.equal(turn.reactions[0]?.emoji, "✅")
    assert.equal(turn.roleChanges[0]?.action, "add")
    assert.deepEqual(world.capabilityViolations(), [])
    assert.ok(world.snapshot().auditLogs.length >= 1)
})
```

## Build decoded model fixtures for unit tests

Pure helper functions and formatting modules often take decoded camelCase SDK models (`User`, `Guild`, `GuildChannel`, `GuildThreadChannel`, `GuildRole`, `GuildMember`, `Message`, `GuildVoiceState`) rather than snake_case wire payloads. Every fixture set exposes `fixtures.decoded`, and `createModelFixtures(base?)` creates an independent set of frozen camelCase model builders with partial overrides and no type casts:

```ts
import assert from "node:assert/strict"
import { test } from "node:test"
import type { Message } from "@neontechspace/fluxerly"
import { createModelFixtures } from "@neontechspace/fluxerly/testing"

function formatAuditSummary(message: Message): string {
    return `${message.author.username} in <#${message.channelId}>: ${message.content}`
}

test("decoded model fixtures build typed camelCase models", () => {
    const models = createModelFixtures()
    const author = models.user({ username: "ada" })
    const message = models.message({ author, content: "Opened ticket #42" })

    assert.equal(formatAuditSummary(message), `ada in <#${models.ids.channel}>: Opened ticket #42`)
    assert.equal(models.member({ user: author }).user?.id, author.id)
})
```

Pass an existing `createFixtures()` set to `createModelFixtures(base)` (or read `test.fixtures.decoded` directly) when unit tests need decoded models and wire payloads to share the exact same deterministic snowflake IDs

## Gate requests, wait for handlers and replay tapes

For timing-sensitive flows, race conditions and recorded incident reproductions, three test controls remove arbitrary sleeps:

- Request gates (`rest.hold`): Call `test.rest.hold(matcher)` to pause the next single matching HTTP request until the test calls `hold.release(response?)` or `hold.reject(error?)`. The route disarms synchronously on its first match, `hold.reject()` fails the request without polluting `failures()`, and client shutdown rejects an unmatched `hold.request` with `ClientClosedError`
- Handler completion (`waitForHandled`): Call `test.waitForHandled(event, { filter?, timeoutMs? })` before emitting a dispatch to wait until the matching event arrives and every subscribed async handler finishes processing it
- Deterministic tape replay (`replay`): Call `test.replay(events, { intervalMs?, settleEach?, skipIgnored?, timeoutMs? })` with Fluxerly capture entries (`{ event, payload }`), `{ type, payload }` or raw gateway frames (`{ t, d }`). Under `clock: "manual"`, each entry's `delayMs`, `atMs` or shared `intervalMs` advances the manual clock deterministically without real waiting

```ts
import assert from "node:assert/strict"
import { test } from "node:test"
import { createTestClient } from "@neontechspace/fluxerly/testing"

test("hold gates concurrent requests, waitForHandled tracks handlers and replay advances manual time", async (t) => {
    const testClient = createTestClient({ clock: "manual" })
    t.after(() => testClient.shutdown())
    const timeline: string[] = []

    testClient.client.on("messageCreate", async (message) => {
        if (message.content === "!sync") {
            await testClient.client.messages.send(message.channelId, "saved")
        }
        timeline.push(message.content)
    })
    testClient.client.schedule(
        () => {
            timeline.push("scheduled")
        },
        { delayMs: 5_000 },
    )
    await testClient.ready()

    const gate = testClient.rest.hold("POST /channels/:id/messages")
    const handled = testClient.waitForHandled("messageCreate", {
        filter: (message) => message.content === "!sync",
        timeoutMs: 2_000,
    })
    testClient.emit("MESSAGE_CREATE", testClient.fixtures.message({ content: "!sync" }))

    const intercepted = await gate.request
    assert.equal((intercepted.body as { content?: string }).content, "saved")
    gate.release({ body: testClient.fixtures.message({ content: "saved" }) })
    await handled

    await testClient.replay(
        [
            { event: "MESSAGE_CREATE", payload: testClient.fixtures.message({ content: "first" }) },
            { t: "MESSAGE_CREATE", d: testClient.fixtures.message({ content: "second" }), delayMs: 6_000 },
        ],
        { skipIgnored: true },
    )
    assert.deepEqual(timeline, ["!sync", "first", "scheduled", "second"])
})
```

## Intercept writes with createDryRunTransport

Use `createDryRunTransport(baseTransport?, options?)` when running a bot or maintenance script against real read endpoints while blocking every mutation. The wrapper forwards `GET` and `HEAD` requests to the base transport and intercepts every `POST`, `PUT`, `PATCH` and `DELETE` request, recording them in `writes()` without credentials and returning synthetic responses:

```ts
import assert from "node:assert/strict"
import { test } from "node:test"
import { createClient } from "@neontechspace/fluxerly"
import { createDryRunTransport, fixtures } from "@neontechspace/fluxerly/testing"

test("dry-run transport forwards reads and captures every write", async () => {
    const botUser = fixtures.botUser({ username: "audit-bot" })
    const observedWrites: string[] = []

    const dryRun = createDryRunTransport(
        {
            fetch: async (url) => {
                if (url.endsWith("/.well-known/fluxer")) {
                    return Response.json({
                        api_code_version: 1,
                        endpoints: {
                            api: "https://api.fluxer.app",
                            api_client: "https://api.fluxer.app",
                            api_public: "https://api.fluxer.app",
                            gateway: "wss://gateway.fluxer.app",
                            media: "https://media.fluxer.app",
                            static_cdn: "https://cdn.fluxer.app",
                            marketing: "https://fluxer.app",
                            admin: "https://admin.fluxer.app",
                            invite: "https://fluxer.gg",
                            gift: "https://fluxer.gift",
                            webapp: "https://web.fluxer.app",
                        },
                        features: { presigned_attachment_uploads: false },
                    })
                }
                if (url.endsWith("/users/@me")) return Response.json(botUser)
                return Response.json({ code: "NOT_FOUND", message: "Not found" }, { status: 404 })
            },
        },
        {
            author: botUser,
            onWrite: (request) => {
                observedWrites.push(`${request.method} ${request.path}`)
            },
        },
    )

    const client = createClient({ token: "dry-run-token", transport: dryRun })
    try {
        const me = await client.users.fetchSelf()
        assert.equal(me.isOk() && me.value.username, "audit-bot")

        const sent = await client.messages.send(fixtures.ids.channel, "Dry-run preview")
        assert.equal(sent.isOk() && sent.value.content, "Dry-run preview")

        assert.deepEqual(observedWrites, [`POST /channels/${fixtures.ids.channel}/messages`])
        assert.equal(dryRun.writes().length, 1)
        dryRun.clearWrites()
        assert.equal(dryRun.writes().length, 0)
    } finally {
        await client.shutdown()
    }
})
```

Pass the `DryRunTransport` directly as `createClient({ token, transport: dryRun })`, or pass `dryRun.transport` when only a plain `TransportOptions` object is expected. Supply `options.respond` to customize synthetic responses for specific write routes

## Inspect what the bot sent

The `say` and `react` calls now count only confirmed sends, just like `turn().replies`. When updating a test that counted attempts, filter `requests()` for message sends or inspect the matching route's `requests()`. A message deleted later in the same turn still counts as a confirmed send

| Response to a send | Attempts | Confirmed replies |
| --- | --- | --- |
| HTTP 403 denies permission | 1 | 0 |
| HTTP 429 followed by a successful retry | 2 | 1 |
| HTTP 200 with an unreadable message body | 1 | 0 |

After the bot settles, read `responseStatus` and `outcome` directly on each request. A confirmed send exposes `sentMessage` and a confirmed edit exposes `editedMessage`. An `unknown` outcome means the write may have reached Fluxer. Check the destination before [trying again](/docs/reliability/#send-once-when-the-outcome-is-uncertain)

The test client records everything, without the token or Authorization header:

- HTTP requests: The `requests()` method lists each one with its method, path, query, parsed JSON body and uploaded `files`. Each `TestRequestFile` exposes `bytes()` for a fresh `Uint8Array` copy and `text()` for UTF-8 decoding so tests can assert uploaded file payloads directly
- Gateway commands: The `commands()` method lists what the client sent to the gateway, such as presence updates, member chunk requests or voice state updates
- Logs: The `logs()` method returns the records the client produced, which are kept out of the console
- Failures: The `failures()` method returns the Error records of handler and command failures no `onError` hook received, even when the logging level or deduplication keeps them out of `logs()`
- Counters: The `counters()` method returns the same running totals as `client.diagnostics().counters`

Each `rest.respond` call returns a route whose `requests()` lists only the requests it answered, `next()` waits for the next one and `remove()` stops it. For a one-off error or retry such as a single HTTP 429 or 503, use `rest.respondOnce(matcher, response)`. It removes itself immediately on the first match so concurrent requests cannot match it twice. When several routes match, the newest one wins, and a matcher can be a `"METHOD /path/:param"` string, a RegExp, an object or a function

A handler that throws makes the request fail as a network error, and that does not always fail the test. Check request contents with `next()` or `requests()` after the call instead

To intercept and reply to outbound client gateway commands (for example opcode 4 Voice State Update, opcode 8 Request Guild Members or opcode 15 Request Guild Counts), register a route with `gateway.onCommand(matcher, handler?)`. The matcher accepts a numeric opcode or predicate function, and the handler receives `(command, controls)` where `controls.emit(type, payload)` and `controls.emitGatewayError(data)` deliver replies to the command's shard:

```ts
import assert from "node:assert/strict"
import { test } from "node:test"
import { createTestClient } from "@neontechspace/fluxerly/testing"

test("voice.joinAndWait resolves from a gateway command reply", async (t) => {
    const bot = createTestClient()
    t.after(() => bot.shutdown())
    const { guild, channel } = bot.fixtures.ids

    const route = bot.gateway.onCommand(4, (_command, controls) => {
        controls.emit("VOICE_SERVER_UPDATE", {
            guild_id: guild,
            channel_id: channel,
            connection_id: "conn-1",
            endpoint: "wss://voice.example",
            token: "test-voice-token",
        })
    })

    await bot.ready()
    const grant = await bot.client.voice.joinAndWait({ guildId: guild, channelId: channel })
    assert.equal(grant.isOk(), true)
    assert.equal(route.commands().length, 1)
})
```

## Simulate locally and export tests

Use [`fluxerly simulate`](/docs/cli/#simulate-a-bot-offline-with-simulate) to run the same `TestWorld` interactively in a terminal without a token or network. Switch personas with `:persona moderator`, trigger reactions with `:react last ✅`, inject faults with `:fault 429` and save the session as a standalone `node:test` file with `:export tests/session.test.ts`

The simulator and [local Playground](/docs/cli/#develop-interactively-with-dev) can turn a session into a regression test. Review the expected effects before keeping it. For a ticket, check the reply destination, who can see the new channel and whether closing it removed the correct channel. Use fictional messages and IDs so recordings contain no private data

For custom assertions, both testing entry points export `recordedEffects(world, requests, replies?, options?)`. Save the request count before a step, then pass `testBot.requests().slice(before)` as `requests` immediately after the bot settles. Pass `{ previousRequests: testBot.requests().slice(0, before), secrets: [token] }` as the fourth argument to keep references consistent across steps and mask custom secrets of six or more characters. The ordered effects include messages, edits, deletions, channel access, role changes and moderation actions

<details>
<summary>Fixtures, shards and reconnects</summary>

Each test client has its own `fixtures`, whose builders return snake_case wire payloads for users, the bot user, guilds, `GUILD_CREATE` bodies, channels, roles, members and messages. Their defaults refer to one community, one channel and one author, and `fixtures.ids` holds those IDs. The IDs are deterministic, so the same calls produce the same IDs in every run. The shared `fixtures` export and `createFixtures()` build payloads outside a test client

Pass `{ shardId }` to `emit` to choose the receiving [shard](/docs/glossary/#shard) in a sharded client. Call `disconnect({ code })` to close a shard's connection from the gateway side and watch the client resume, or fail for a code that ends the session. Every recoverable code resumes the same session, including 4007, so `sessionEpoch` stays the same

Pass `endSession: true` to make the test gateway forget the session first, so the client identifies a new one and the next event's `context.sessionEpoch` is higher

The `createTestClient` function accepts every `createClient` option except `transport` and `instance`, which the test transport owns. The `createTestBot` function accepts the bot's `runBot` options and ignores `signal`, `processSignals`, `reportFailure` and `drainMs`

</details>

## Test a denied permission

The default fixture author owns the community and so has every permission. To test a denied permission, give the community a different owner and answer the reads the guard makes

```ts playground
import assert from "node:assert/strict"
import { test } from "node:test"
import { guards } from "@neontechspace/fluxerly"
import { createTestBot } from "@neontechspace/fluxerly/testing"

test("!ban needs BanMembers", async (t) => {
    const testBot = createTestBot({
        commands: {
            prefix: "!",
            commands: {
                ban: {
                    guard: guards.requirePermissions(["BanMembers"]),
                    execute: ({ reply }) => reply("Banned"),
                },
            },
        },
    })
    t.after(() => testBot.shutdown())
    const { guild, channel, user, bot: botId } = testBot.fixtures.ids
    testBot.rest.respond(`GET /guilds/${guild}`, { body: testBot.fixtures.guild({ owner_id: botId }) })
    testBot.rest.respond(`GET /guilds/${guild}/members/${user}`, { body: testBot.fixtures.member() })
    testBot.rest.respond(`GET /guilds/${guild}/roles`, { body: [testBot.fixtures.role({ id: guild, permissions: "0" })] })
    testBot.rest.respond(`GET /channels/${channel}`, { body: testBot.fixtures.channel() })
    await testBot.ready()

    const replies = await testBot.say("!ban")
    assert.ok(!replies.some((message) => message.content === "Banned"))
})
```

## Test Effect programs

The `@neontechspace/fluxerly/effect/testing` entry point provides the same `createTestBot` and `createTestClient` for the Effect API. Its test clients are scoped: Closing the Scope shuts the client down, and `ready`, `emit`, `next` and `idle` are Effects. The [Effect application testing guide](/docs/effect-application-testing/) covers testing Effect bots, including time-based behavior

The reference lists every control and option: [Testing](/docs/api/testing/) for the default API, and [Effect testing](/docs/api/effect-testing/) alongside the [`FluxerTestClient`](/docs/api/effect-testing/fluxertestclient/) service for the Effect API
