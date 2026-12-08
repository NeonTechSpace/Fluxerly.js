---
name: fluxerly
description: Build, configure, diagnose and test Fluxer bots with @neontechspace/fluxerly (Fluxerly.js) in JavaScript, TypeScript or Effect on Node.js
---

# Fluxerly.js bot skill

Use this skill when building, updating, diagnosing or testing a Fluxer bot or application with `@neontechspace/fluxerly` (Fluxerly.js)

## Requirements

- Runtime: Node.js 26.13 or newer, ESM-only (`"type": "module"` in `package.json`)
- TypeScript: Node.js runs `.ts` directly without building. Type checking requires TypeScript 7 and `@types/node`
- Entry points: `@neontechspace/fluxerly`, `@neontechspace/fluxerly/effect`, `@neontechspace/fluxerly/testing` and `@neontechspace/fluxerly/effect/testing`. Never import from `dist` or `src`
- Native Effect API (`@neontechspace/fluxerly/effect`): Effect 4 matching the installed package's `peerDependencies.effect` range

## Fast start and CLI commands

Install or scaffold a runnable bot project with tests:

```sh
npm install @neontechspace/fluxerly
pnpm dlx @neontechspace/fluxerly init --template ts --dir my-bot
# Or start from a curated example: pnpm dlx @neontechspace/fluxerly init my-bot --example moderation
# Templates: js | ts | effect. Examples: starter | small-bot | moderation | reaction-roles | tickets | welcome
# Options: --dir <folder>, --pm npm|pnpm|bun, --no-install
```

Run offline project verification, opt-in credential verification, offline bot simulation, redacted triage, agent instruction sync and invite URL generation:

```sh
pnpm exec fluxerly doctor --dir my-bot --json --strict
pnpm exec fluxerly verify --dir my-bot
pnpm exec fluxerly simulate bot.ts
pnpm exec fluxerly triage --print
pnpm exec fluxerly triage --json
cat bot.log | pnpm exec fluxerly triage --log - --print
pnpm exec fluxerly triage --run "node bot.ts" --timeout 60s
pnpm exec fluxerly agents --dir my-bot --target all
pnpm exec fluxerly agents --check
pnpm exec fluxerly invite <applicationId> --permissions ViewChannel,SendMessages,ReadMessageHistory
# Pass --help to any subcommand for full flags and options
```

Keep `FLUXER_BOT_TOKEN` in `.env` (never in code, logs or commits) and start with `node --env-file-if-exists=.env bot.ts` (or `bot.js`)

## Non-negotiable SDK rules

1. Import only from `@neontechspace/fluxerly`, `@neontechspace/fluxerly/effect`, `@neontechspace/fluxerly/testing` or `@neontechspace/fluxerly/effect/testing`, never from `dist` or `src`
2. Use `defineBot` and `runBot` for bots, starting only under `if (import.meta.main)` so tests can import `bot` without connecting. Use `createClient({ token })` only for manual lifecycle control
3. In the default API, every network call returns `ResultAsync`. Always `await` and check `result.isErr()`, unwrap with `await orThrow(...)`, or return the `ResultAsync` from a handler so the SDK reports expected failures
4. Read the bot token from `process.env.FLUXER_BOT_TOKEN` and never hardcode or log it
5. Use only methods declared in `node_modules/@neontechspace/fluxerly/dist/api/default/*.d.ts` (or `dist/api/effect/*.d.ts`)
6. Test every bot behavior with `createTestBot` and `createTestWorld` from `@neontechspace/fluxerly/testing` (or `@neontechspace/fluxerly/effect/testing`) before running live
7. Diagnose failures with `FLUXERLY_LOG_FORMAT=json`, `fluxerly doctor --json --strict`, `fluxerly simulate` and `fluxerly triage --print`, matching on `LogRecord.code` and `ErrorInfo` fields rather than log prose

## Patterns that do not exist in Fluxerly

- No `new Client()` or `client.login(token)`: Use `runBot({ token, ...bot })`, or `createClient({ token })` followed by `client.run()`
- No intents: Fluxer delivers events by permissions, visibility and subscriptions (member presence updates use `client.presence.setMembers`)
- No slash commands or interactions: Commands are prefix commands under `runBot({ commands: { prefix, commands } })`
- Messages and channels are read-only data without methods: No `message.reply()`, `message.delete()` or `channel.send()`. Use handler `{ reply }` or `client.messages.send(channelId, content)`
- Event handlers in `runBot` receive a context object `{ message, reply, client, signal }`, not a bare message
- Bot authors use `message.author.isBot`, not `message.author.bot` (`runBot` already skips bot messages unless `ignoreBots: false`)
- Communities are named guilds in SDK identifiers such as `guildId`
- Voice signaling and stages only, no LiveKit audio transport: Use `client.voice` for gateway voice signaling (community channels and private calls with `guildId: null` on shard 0) and `client.stages` for live stage channels, passing the typed `voiceServerUpdate` grant to a custom media client while built-in audio transport waits for Fluxer's own native voice engine

## Minimal testable TypeScript bot

Keep options in an exported `defineBot` object and start under `import.meta.main` so tests import `bot` without connecting:

```ts
import { EmbedBuilder, commands, defineBot, format, guards, runBot } from "@neontechspace/fluxerly"

export const bot = defineBot({
    commands: {
        prefix: "!",
        parse: commands.parseQuoted,
        commands: {
            ping: {
                description: "Reply with Pong",
                execute: ({ reply }) => reply("Pong!"),
            },
            say: {
                guard: [guards.guildOnly(), guards.requirePermissions(["SendMessages"])],
                cooldown: { durationMs: 10_000, per: "user" },
                arguments: { text: { type: "text", rest: true } },
                execute: ({ values, reply }) => reply(values.text),
            },
            help: { execute: ({ sendHelp }) => sendHelp() },
        },
    },
    events: {
        messageCreate: ({ message, reply }) => {
            if (message.content !== "!info") return
            const embed = new EmbedBuilder().title("Channel").description(format.channelMention(message.channelId))
            return reply({ embeds: [embed] })
        },
    },
})

if (import.meta.main) await runBot({ token: process.env.FLUXER_BOT_TOKEN, ...bot })
```

- Guards and command groups: Use `guards.guildOnly()`, `dmOnly()`, `channelOnly(ids)`, `ownerOnly(ids?)`, `guildOwnerOnly()`, `requirePermissions(names)`, `requireBotPermissions(names)`, `requireRoles(roleIds, options?)`, combinators `guards.all(...)`, `guards.any(...)`, `guards.not(...)` and post-parse `canManage(argumentName, options?)` in `afterParse`. Command groups registered with `router.registerGroup` accept inline `guard` and `cooldown` inherited by member commands, and routers accept `cooldownStore`. Community guards narrow `context.message.guildId` to `string` across `afterParse`, `cooldown.key` and `execute`
- Arguments and command context: Argument schemas support `default` (`text`, `boolean`, `choice`, `custom`), `minLength`/`maxLength` (`text`), `caseInsensitive` (`choice`) and case-insensitive duration units (`10M`, `1H30M`, `7D`). Cooldowns use `{ durationMs, per: "user" | "channel" | "guild" }`. Context provides `help()` (including focused `help({ command })`), `sendHelp()`, `confirm(prompt, options?)`, `paginate(pages)`, `client` and `signal`
- Bot lifecycle and event streams: The `runBot` function accepts `teardown` (runs once after `client.shutdown({ drainMs })` finishes), skips bot messages (`ignoreBots: false` disables), stops cleanly on SIGINT and SIGTERM (`processSignals: false` disables), logs fatal failures once and sets exit code 1. Use `client.onMany(events, handler, { partition })` for shared per-key ordered queues, `client.subscribe(event, { includeContext: true })` for `{ payload, context }` streams and `HandlerOptions.hungHandlerMs` for `events.handlerHung` warnings
- Scaling, caching and supervision: Use `gateway: { compress: "zstd-stream" }` for compressed streams, singleflight `getOrFetch` / `getAllOrFetch` on cached namespaces, `createFileCacheSnapshotStore` for L2 cache snapshots, `createRateLimitCoordinatorServer` / `createHttpRateLimitCoordinator` for multi-host REST rate-limit coordination, and `supervisor` typed JSON IPC (`broadcast`, `requestForGuild`, `restartChild`, `rollingRestart`, `watchdogMs`)
- Stage channels and voice signaling: Use `client.stages` (`create`, `fetch`, `edit`, `delete`, gated by Fluxer's `STAGE_CHANNELS` community feature) and `client.voice` (`join`, `joinAndWait`, `leave`, `leaveCall`, `disconnectAll`, `updateState` supporting community channels and private calls with `guildId: null` plus `viewerStreamKeys`/`latitude`/`longitude`/`isMobile`/`p2p`, `getRegions`, opt-in `cache.voiceStates` lookups, `fetchSelfState`, `fetchUserState`, `updateSelfState`, `updateUserState`) alongside `VoiceState` (`guildId: string | null`), `GuildVoiceState`, `CallVoiceState`, `gateway.e2eeCapable`, stage events and opcode 12 `gatewayError` events while keeping `gateway.ignoredEvents: "auto"`
- Builders, assets and constants: Pass `MessageBuilder` (`.tts()`, `.nonce()`, `.suppressEmbeds()`, `.suppressNotifications()`, dynamic `addEmbeds`) directly to sends and replies, and use `EmbedBuilder.from`, `.clone()` and `.image(url)` / `.thumbnail(url)` / `.footer(text)`. Helpers and constants include `permissionBits.overwrite`, `format`, `links`, `snowflakes`, `display`, `assets` (`directMessageIcon`, `webhookAvatar`, `profileBadge`, `displayMemberBanner`, `AssetQualities` `quality`/`download`), `text`, `colors`, `parseWebhookUrl`, `createWebhookClient.fromUrl`, `ChannelType.DM`/`GroupDM`, `GuildChannelType`, `GuildFeatures`, `GuildDisabledOperations`, `UserFlags`, `ConnectionTypes`, `ConnectionVisibilityFlags`, `UserPremiumTypes`, `UserAuthenticatorTypes`, `StagePrivacyLevel`, `GatewayOpcode`, `GatewayCloseCode`, `IdentifyFlags`, `MemberListOps`, `MessageAttachmentFlags`, `EmbedMediaFlags`, `MessageEmbedTypes`, `MessageReferenceTypes`, `ThreadMemberFlags`, `ForumTagSettings`, `GiftDurationTypes` and `ExpressionBase`/`ExpressionMetadata` (with `nsfw` on `GuildEmoji`/`GuildSticker`) (keep IDs as decimal strings)
- Attachments, collectors, reads and subscriptions: Use `client.attachments.download(attachment, { maxBytes })` or `client.attachments.stream(attachment, { maxBytes })` (supporting `refreshOnExpiry: true` and media-proxy transforms `width`/`height`/`format`/`quality`/`animated`/`download`/`effort`), `client.messages.collect`, `collectReactions`, `confirm`, reaction `{ sessionId }`, atomic `client.members.edit`, `client.gifts.fetch`, `client.users.fetchSelf` (`SelfUser`, stripped to public `User` in `cache.users`), `users.checkTag`, `users.fetchProfile` (with mutuals/connections/`guildMember`), `client.directMessages.openGroup` (`editGroup` `nsfw`, `close`/`removeRecipient` `silent`+`deleteMessages`), `client.channels.edit` `parentId`, `channels.delete` / `guilds.leave` `deleteMessages`, `client.instance.fetchExperiments` (ETag/304), `instance.fetchBadges` `version`, `client.application.fetch` (`owner`/`bot`/`redirectUris`/`verifyKey`), `fetchPublic`, `client.webhooks.fetchCredentials`, `WebhookClient.send` (`tts`, `wait: false`), `client.roles.fetchCanManage` and `client.members.fetchCanManage` (`preferCache`), `client.gateway.fetchBot`, `getReadyInfo`, `getSessionId`, `requestForumUnreads`, `updateSubscriptions` (Opcode 14 across 12 fields, `{ [channelId]: [] }` unsubscribe, decoded replies on `guildSync`/`guildMemberListUpdate`/`threadMemberListUpdate`/`stageAudienceListUpdate`), `shardReady`, `rateLimited`, `oauth.createState()`, `oauthClient.fetchUser` (`OAuthUser`), `fetchGuild`, `fetchGuildRoles`, `oauthClient.call` and `oauthClient.request`

## Zero-network bot test

```ts
import assert from "node:assert/strict"
import { test } from "node:test"
import { createTestBot } from "@neontechspace/fluxerly/testing"
import { bot } from "./bot.ts"

test("commands answer as expected", async () => {
    await using testBot = createTestBot(bot)
    await testBot.ready()

    const replies = await testBot.say("!ping")
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(
        replies.map((message) => message.content),
        ["Pong!"],
    )
})
```

- Controls: `createTestWorld`, `ready()`, `say(content, { persona })`, `react(target, emoji, { persona })`, `emit()`, `fixtures`, `rest.respond()`, `rest.respondOnce()`, `gateway.onCommand()`, `requests()` (`file.bytes()` / `file.text()`), `commands()`, `logs()`, `counters()`, `failures()`, `idle()`, `disconnect()` and `clock: "manual"` with `advance(ms)`
- Offline terminal REPL: Run `fluxerly simulate bot.ts` to chat as `owner`, `moderator`, `member` or `dm` and export a runnable `node:test` file with `:export`
- Run tests with a timeout and forced exit: `node --test --test-timeout=30000 --test-force-exit`

## Results, error handling and raw access

```ts
import { createClient, describeError, errors, orThrow, type Attachment } from "@neontechspace/fluxerly"

export async function sendAndInspect(channelId: string, attachment: Attachment) {
    await using client = createClient({ token: process.env.FLUXER_BOT_TOKEN })

    client.on("raw", (dispatch) => {
        if (dispatch.documented && dispatch.t === "FORUM_UNREADS") void dispatch.d.channel_id
    })

    const sent = await client.messages.send(channelId, "Hello")
    if (sent.isErr()) {
        if (errors.isNotFound(sent.error, "channel")) return
        if (errors.apiCode(sent.error) === "missingPermissions") return
        if (errors.isRetryable(sent.error) && errors.outcome(sent.error) === "notDispatched") {
            const waitMs = errors.retryAfterMs(sent.error)
            if (waitMs !== undefined) await new Promise((resolve) => setTimeout(resolve, waitMs))
        }
        errors.match(sent.error, {
            MessageError: (error) => console.warn(error.reason),
            _: (error) => console.error(describeError(error, { color: "auto" })),
        })
        return
    }

    const bytes = await orThrow(client.attachments.download(attachment, { maxBytes: 1_048_576 }))
    return { messageId: sent.value.id, byteLength: bytes.byteLength }
}
```

- Inspect failures with `errors.apiCode(error)`, `errors.status(error)`, `errors.requiredPermissions(error)`, `errors.isNotFound(error, resource?)` (including `"ban"` for `UNKNOWN_BAN`, noting hidden community channels also return HTTP 404 `UNKNOWN_CHANNEL`, with Effect `Cause` unwrapping), `errors.isRetryable(error)`, `errors.retryAfterMs(error)`, `errors.outcome(error)` and `errors.match(error, handlers)`
- Retry safety: Never repeat a write whose `errors.outcome(error)` is `"unknown"` or `undefined` without checking Fluxer's state first. Wait `errors.retryAfterMs(error)` when present, use a fresh stream or bytes when `details.streamUsed` is true, and create a new client after a failed `client.run()`
- Structured inspection: Read `error.hint`, `error.inputValidation` (`path`, `constraint`, `explanation`), `error.apiError` (`code`, `providerCode`, `validationErrors`), `error.details.requiredPermissions` and `error.details.streamUsed`. Format errors with `describeError(error, { color: "auto" })` and failure reports with `report.describe({ color: "auto" })`
- Raw access: Use `client.rest.call("METHOD /path/{param}", { params, query, body })` (typed Fluxer routes), `client.rest.request` (unlisted routes), `client.gateway.send` (raw opcodes with `GatewayOpcode`) and `client.on("raw", (dispatch) => ...)` (noting `dispatch.s` is `number | null`, and checking `dispatch.documented` before narrowing on `dispatch.t`)

## Logging, error codes and diagnostics

Capture machine-readable logs and run offline diagnostics instead of scraping ANSI output:

```sh
FLUXERLY_LOG_FORMAT=json FLUXERLY_DEBUG=rest,gateway node --env-file=.env bot.ts
FLUXERLY_LOG_COLOR=0 node --env-file=.env bot.ts
NO_COLOR=1 node --env-file=.env bot.ts
```

- Environment controls: `FLUXERLY_LOG_FORMAT=json` emits one JSON `LogRecord` per line. `FLUXERLY_LOG_COLOR=0` or non-empty `NO_COLOR=1` disables color (empty `NO_COLOR=""` leaves color enabled, and `FORCE_COLOR=0` or `TERM=dumb` disables automatic color). `FLUXERLY_DEBUG=1` or a comma-separated list enables Debug across the 10 categories: `lifecycle`, `gateway`, `rest`, `ratelimit`, `cache`, `events`, `commands`, `collectors`, `supervisor`, `sdk`
- `LogRecord` fields: Inspect `code`, `category`, `requestId` (correlates one REST request across attempts, retries, rate limits and payloads), `shardId`, `route`, `event`, `command`, `status`, `closeCode`, `delayMs` and `hint`
- `ErrorInfo` fields (`record.error` and `record.otherErrors`): Inspect `error.code`, `error.hint`, `error.retryable`, `error.retryAfterMs`, `error.validationErrors` (`path`, `providerCode`, `explanation`) and `error.details`
- Diagnostics counters: Read `client.diagnostics().counters` for handler failures, drops, retries, rate-limit waits and reconnect totals

First codes to search for in logs:

| Code                        | Meaning                                                                           | First place to check                                             |
| --------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `lifecycle.botFailed`       | The `runBot` function stopped on an unreported failure and set exit code 1        | `error.code`, `error.hint`, `error.retryable`                    |
| `lifecycle.connectionEnded` | A shard stopped permanently                                                       | `closeCode`, `shardId`, `error.hint`                             |
| `rest.rejected`             | Fluxer rejected a token or permission (HTTP 401/403 or invalid webhook token 404) | `requestId`, `route`, `status`, `hint`, `fields.apiError`        |
| `rest.responseRejected`     | A 2xx Fluxer response did not match the expected shape                            | `requestId`, `route`, `status`, `fields.field`                   |
| `rest.busy`                 | Local REST queue or upload byte budget is full                                    | `fields.budget`, `fields.queuedRequests`, `hint`                 |
| `ratelimit.wait`            | A 429 response paused a route or the whole client                                 | `requestId`, `route`, `delayMs`, `fields.pause`, `fields.global` |
| `gateway.dispatchRejected`  | A gateway dispatch failed validation and was skipped                              | `shardId`, `fields.field`, `fields.dispatch`                     |
| `events.handlerFailed`      | An event handler failed without `onError`                                         | `event`, `subscriptionId`, `error.code`, `error.hint`            |
| `events.dropped`            | A full subscription queue dropped an event                                        | `event`, `subscriptionId`, `hint`                                |
| `commands.failed`           | A prefix command failed without `onError`                                         | `command`, `error.code`, `error.hint`, `error.validationErrors`  |

Offline diagnostics and catalogues:

- CLI: `fluxerly doctor --json --strict`, `fluxerly triage --print`, `fluxerly triage --json`, `fluxerly triage --log - --print` and `fluxerly triage --run "..." --timeout 60s`
- Local catalogue: `node_modules/@neontechspace/fluxerly/src/internal/code-catalogue.ts`
- Online catalogue: https://fluxerly.neontechspace.com/docs/codes/

## Effect entry point

Import `@neontechspace/fluxerly/effect` when using Effect 4 (within `peerDependencies.effect`). Compose with `Effect.gen` and `yield*`, keep clients in `Effect.scoped` or `FluxerClient.layer` / `FluxerClient.layerConfig`, pass `processSignals: true` to native `runBot` when not using `NodeRuntime.runMain`, and test with `@neontechspace/fluxerly/effect/testing` (`dist/effect-testing.d.ts`):

```ts
import { Effect } from "effect"
import { createClient } from "@neontechspace/fluxerly/effect"

export function sendWithEffect(token: string, channelId: string, content: string) {
    return Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const client = yield* createClient({ token })
                const sent = yield* client.messages.send(channelId, content)
                return sent.id
            }),
        ),
    )
}
```

## Reference map

Read installed declarations first under `node_modules/@neontechspace/fluxerly/agents/AGENTS.md`, `dist/api/default/*.d.ts`, `dist/api/effect/*.d.ts`, `dist/testing.d.ts` and `dist/effect-testing.d.ts`. Online AI docs live at:

- [Task index](https://fluxerly.neontechspace.com/docs/where-do-i.md)
- [Error and log codes (interactive matcher)](https://fluxerly.neontechspace.com/docs/codes/) and [Markdown catalogue](https://fluxerly.neontechspace.com/docs/codes.md)
- [Endpoint coverage map (Markdown)](https://fluxerly.neontechspace.com/docs/api/endpoints.md)
- [JS/TS client methods by task](https://fluxerly.neontechspace.com/docs/api/tasks-js.md)
- [Effect client methods by task](https://fluxerly.neontechspace.com/docs/api/tasks-effect.md)
- [Every client method by task](https://fluxerly.neontechspace.com/docs/api/tasks.md)
- [Condensed API reference](https://fluxerly.neontechspace.com/docs/llms-reference.txt)
- [Docs index](https://fluxerly.neontechspace.com/docs/llms.txt) and [all guides](https://fluxerly.neontechspace.com/docs/llms-full.txt)
