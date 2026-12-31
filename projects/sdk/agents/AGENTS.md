# Using Fluxerly in an application

Use this guide when writing or debugging an application with `@neontechspace/fluxerly`, not when changing the SDK itself.
Follow the application's instructions and the user's scope first. This guide does not authorize access to accounts, credentials or live channels

Paths starting with `node_modules/@neontechspace/fluxerly/` point into the installed package

## Rules

<!-- fluxerly-rules:start -->

1. Import only from `@neontechspace/fluxerly`, `@neontechspace/fluxerly/effect`, `@neontechspace/fluxerly/testing`, `@neontechspace/fluxerly/effect/testing` or the opt-in subpath entry points (`/core`, `/edge`, `/preflight`, `/panels`, `/bulk`, `/health`, `/otel`), never from `dist` or `src` files
2. Use `defineBot` and `runBot` for bots, starting under `if (import.meta.main)` so tests can import the bot without connecting. Use `createClient` only when the application needs manual connection and shutdown control
3. In the default API, network and I/O calls return `ResultAsync`. Check `result.isErr()` before reading `result.value`, unwrap with `orThrow`, or return the call from a handler so the SDK reports expected failures. In the Effect API, execute the Effect and handle its error channel
4. Read the bot token from the environment, such as `FLUXER_BOT_TOKEN`, and keep it out of code, logs and commits
5. The SDK is ESM-only. Set `"type": "module"` in `package.json`. Use the latest Node.js 26 patch for new bots. Supported minimums are 22.22.2, 24.15.0 and 26.13.0 on their respective LTS lines
6. Use only methods declared in the installed type files, even when another method name seems likely, and report a missing method instead of inventing one
7. Test default API bots with `createTestBot` and `createTestWorld` from `@neontechspace/fluxerly/testing` and Effect bots with `createTestBot`, `runTestBot` and `createTestWorld` from `@neontechspace/fluxerly/effect/testing`. Neither needs a token or network
8. Diagnose failures with `FLUXERLY_LOG_FORMAT=json`, `fluxerly codes`, `fluxerly doctor --offline --json --strict`, `fluxerly simulate` and `fluxerly triage --print`, matching on `LogRecord.code` and `ErrorInfo` fields rather than log prose

<!-- fluxerly-rules:end -->

## Start from the starter bot

This is `node_modules/@neontechspace/fluxerly/examples/starter/bot.js`, which `fluxerly init` writes. The same folder also holds `bot.ts` and the native Effect starter `bot-effect.ts`

```js
import { defineBot, permissionBits, runBot } from "@neontechspace/fluxerly"

// The bot's options without its token, so its test can run them through createTestBot without a token or a network
export const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            // Returning the reply reports a failed send to the log
            ping: { execute: ({ reply }) => reply("Pong!") },
        },
    },
})

// Only the offline tests and simulators use this role
export const simulateWorld = {
    enforcePermissions: true,
    botPermissions: permissionBits.from(["ViewChannel", "SendMessages", "ReadMessageHistory"]),
}

// Running this file starts the bot, while importing it from a test does not.
// A failure that stops the bot, such as a rejected token, is logged and sets a failing exit code
if (import.meta.main) await runBot({ token: process.env.FLUXER_BOT_TOKEN, ...bot })
```

- Run locally with `node --env-file=.env bot.js` (or `bot.ts`), with `FLUXER_BOT_TOKEN=...` in `.env`
- Keep options in an exported `defineBot` call and start under `if (import.meta.main)` so tests import `bot` without a token or network
- A project from `fluxerly init` includes `bot.test.js` or `bot.test.ts`, run by `npm test`, `pnpm test` or `bun run test`

## Patterns that do not exist in Fluxerly

- No `new Client()` or `client.login(token)`: Use `runBot({ token, ... })`, or `createClient({ token })` followed by `client.run()`
- No intents: Fluxer delivers events by permissions, visibility and subscriptions. Member presence updates also need `client.presence.setMembers` with the member IDs
- No slash commands or interactions: Commands are prefix commands such as `!ping`, configured through the `commands` option of `runBot`
- Messages and channels are read-only data without methods: No `message.reply()`, `message.delete()` or `channel.send()`. Use the handler's `reply` helper or `client.messages.send(channelId, content)`
- Event handlers in `runBot` receive a context object such as `({ message, reply })`, not a bare message
- Bot authors use `message.author.isBot`, not `message.author.bot` (`runBot` already skips bot-authored messages unless `ignoreBots` is false)
- Fluxer calls servers communities, and SDK identifiers name them guilds, as in `guildId`

## Check a Result

Network and other I/O operations return `ResultAsync`, whose work starts when the method is called. Await it to get a `Result`, check `isErr()` before reading `.value`, or unwrap with `orThrow`

```ts
import { createClient } from "@neontechspace/fluxerly"

export async function sendOnce(token: string, channelId: string, content: string) {
    const client = createClient({ token })
    try {
        const sent = await client.messages.send(channelId, content)
        // The caller decides how to report a failed send
        if (sent.isErr()) throw sent.error
        return sent.value.id
    } finally {
        await client.shutdown()
    }
}
```

- Sending a single message over HTTP needs no gateway connection. Reuse one client for a long-running bot rather than creating one per message
- Local work returns plain values in the default API (client and router creation, handler registration, cache `get` lookups and pure helpers) and throws `ConfigurationError` or its helper error synchronously on invalid input
- Paginated methods returning `AsyncIterable`, such as `messages.iterateHistory`, start when `for await` pulls the first item. Check each returned `Result`

## Find the right API

1. Read `node_modules/@neontechspace/fluxerly/package.json` for the installed SDK version, required Node.js version and supported import paths under `exports`
2. Unless the application already uses Effect or explicitly requests it, use `@neontechspace/fluxerly` without adding an Effect runtime
3. Open the declaration file named in the task map below and read its JSDoc and referenced option and error types rather than reading whole files
4. Reuse existing SDK helpers, command routing and paginated iterators before writing custom wrappers

Paths below are relative to `node_modules/@neontechspace/fluxerly/`. The Effect API mirrors these modules under `dist/api/effect/` (except `dist/api/default/options.d.ts` and `dist/api/default/results.d.ts`, which have no Effect mirror), plus Effect-only `dist/api/effect/service.d.ts` (`FluxerClient`), `dist/api/effect/hierarchy.d.ts` (`hierarchy`), `dist/api/effect/sharding.d.ts` (`EffectSessionStore`, `EffectIdentifyCoordinator`), `dist/api/effect/failures.d.ts` (`FailureReport`) and top-level `notFoundToUndefined` / `ignoreNotFound` in `dist/effect.d.ts`. Native Effect tests live in `dist/effect-testing.d.ts`. Opt-in subpath entry points export their own top-level declarations listed below

- Run a bot with events, commands and typed `setup` state: `dist/api/default/bot.d.ts` (`defineBot`, `runBot`, plus Effect `Config` token and `layer` in `dist/api/effect/bot.d.ts`)
- Control a client, schedule tasks, listen to reactions and inspect diagnostics: `dist/api/default/client.d.ts`, `dist/client.d.ts`, `dist/api/default/options.d.ts` (`createClient`, `onReactionAdd`, `client.run`, `client.connect`, `client.schedule`, `client.diagnostics`)
- Prefix commands, arguments, guards, dispatch and help pages: `dist/api/default/commands.d.ts`, `dist/default-commands.d.ts`, `dist/api/default/guards.d.ts`, `dist/command-arguments.d.ts` (`router.dispatch`, `router.entries()`, `router.filterHelp`, `guardFeedbackWindowMs`, boolean `aliases: "toggle"`, `commands.parseQuoted(input, { allowUnmatchedQuotes: true })`, `{ type: "text", rest: true, allowUnmatchedQuotes: true }`, dynamic thread-aware `guards.channelOnly` and dynamic `guards.requireRoles`)
- Send, reply, edit, delete, react, pin and read history: `dist/api/default/messages.d.ts`, `dist/reactions.d.ts` (`client.messages`, `reactions` for loose `\ufe0f` matching, `AllowedMentions` with `users` and `roles` as ID lists or `"all"`, `AllowedMentions.none`, `MessageLimits`)
- Embeds, message builders and voice notes: `dist/builders.d.ts`, `dist/messages.d.ts`, `dist/embeds.d.ts`, `dist/voice-notes.d.ts` (`EmbedBuilder`, `EmbedLimits`, `MessageBuilder` with `.from()`/`.clone()`, `voiceWaveform`)
- Collectors and confirmations: `dist/api/default/messages.d.ts`, `dist/api/default/collectors.d.ts`, `dist/collectors.d.ts`, `dist/reaction-confirm.d.ts` (`collect`, `collectReactions`, `confirm`)
- Member moderation and hierarchy: `dist/api/default/members.d.ts` (`client.members`, atomic `edit`, `getOrFetchSelf`, `fetchCanManage`, `fetchCanManageBoth`)
- Roles and role hierarchy: `dist/api/default/roles.d.ts`, `dist/role-hierarchy.d.ts` (`client.roles`, `fetchCanManage`, `hierarchy` with `compareDisplay`, `sort`, `isEveryoneRole`, `partitionManageableRoles`)
- Permissions and overwrites: `dist/api/default/permissions.d.ts`, `dist/permissions.d.ts`, `dist/api/default/helpers.d.ts` (`client.permissions` with `calculateForRoles` and `fetchSnapshot`, standalone `calculatePermissionsForRoles`, `permissionBits` with `overwrite`, `isName`, `isEmptyOverwrite`, `overwriteSatisfies`)
- Channels, stages, threads and forums: `dist/api/default/channels.d.ts`, `dist/channels.d.ts`, `dist/api/default/stages.d.ts`, `dist/stages.d.ts`, `dist/api/default/threads.d.ts` (`client.channels` with `getAllOrFetch`, `getChildThreads`, `edit` `parentId` and `delete` `deleteMessages`, `sortChannels`, `groupChannelsByCategory`, `ChannelType.DM`/`GroupDM`, `GuildChannelType`, `ThreadMemberFlags`, `ForumTagSettings`, `client.stages`, `client.threads` with `search` `slop`/`documentsIndexed`)
- Communities, counts and settings: `dist/api/default/guilds.d.ts`, `dist/guilds.d.ts` (`client.guilds` with `leave` `deleteMessages`, `GuildFeatures`, `GuildDisabledOperations`, `guildFeatures` `toggles`/`patch`)
- Users and direct messages: `dist/api/default/users.d.ts`, `dist/users.d.ts`, `dist/api/default/direct-messages.d.ts` (`client.users` with `SelfUser`, `getOrFetchSelf`, `checkTag` and mutuals/connections in `fetchProfile`, `UserFlags`, `ConnectionTypes`, `ConnectionVisibilityFlags`, `UserPremiumTypes`, `UserAuthenticatorTypes`, `client.directMessages` with `openGroup`, `editGroup` `nsfw` and `close`/`removeRecipient` `silent`+`deleteMessages`)
- Invites, gifts, audit logs and discovery: `dist/api/default/invites.d.ts`, `dist/api/default/gifts.d.ts`, `dist/gifts.d.ts`, `dist/api/default/audit-logs.d.ts`, `dist/audit-logs.d.ts`, `dist/api/default/discovery.d.ts` (`client.gifts.fetch`, `GiftDurationTypes`, `auditLogChanges` `roleDiff`/`permissionDiff`/`overwriteTarget`)
- Presence, application metadata and custom instances: `dist/api/default/presence.d.ts`, `dist/api/default/application.d.ts`, `dist/api/default/instance.d.ts` (`client.presence` with `afk`/`mobile` and `set(input, { force })`, `client.application.fetch` with `owner`/`bot`/`redirectUris`/`verifyKey`, `fetchPublic`, `client.instance` with `resolve`, `fetchBadges` `version` and `fetchExperiments` ETag/304)
- Optional local caches and L2 snapshots: `dist/api/default/cache.d.ts`, `dist/cache.d.ts`, `dist/cache-snapshot.d.ts` (`CacheProfile`, `cache.totalMaxBytes`, `client.cache.exportSnapshot({ kinds })`, `snapshotStore.kinds`, `createFileCacheSnapshotStore`, `serializeCacheSnapshot`, `deserializeCacheSnapshot`)
- Events, subscriptions, shared multi-event queues and middleware: `dist/events.d.ts`, `dist/api/default/events.d.ts` (`EventMap` including `shardReady`, `rateLimited`, `guildSync`, `guildMemberListUpdate`, `threadMemberListUpdate`, `stageAudienceListUpdate`, `PreviousSnapshots.voiceStateUpdate`, `RawDispatch.s: number | null`, `EventContext`, `client.onMany`, `onReactionAdd`, `client.subscribe(event, { includeContext: true })`)
- Gateway voice signaling, voice-state cache and stage voice REST: `dist/api/default/voice.d.ts`, `dist/voice.d.ts` (`VoiceState.guildId: string | null`, `GuildVoiceState`, `CallVoiceState`, `client.voice.join`, `joinAndWait`, `leave`, `leaveCall`, `disconnectAll`, `updateState`, `isGuildSynced`, `getRegions`, `getState`, `getGuildStates`, `getChannelStates`, `getUserStates`, `fetchSelfState`, `fetchUserState`, `updateSelfState`, `updateUserState`)
- Raw REST requests and gateway commands: `dist/api/default/rest.d.ts`, `dist/rest-routes.d.ts`, `dist/api/default/gateway.d.ts`, `dist/gateway.d.ts`, `dist/gateway-payloads.d.ts` (`client.rest.call`, `client.rest.request`, `client.gateway.fetchBot`, `requestForumUnreads`, `updateSubscriptions`, `getReadyInfo`, `getSessionId`, `send`, `GatewayOpcode`, `GatewayCloseCode`, `IdentifyFlags`, `MemberListOps`)
- Errors and Results: `dist/errors.d.ts`, `dist/api-errors.d.ts`, `dist/input-validation.d.ts`, `dist/error-tools.d.ts`, `dist/api/default/results.d.ts` (`errors` with `inspect`, `isMissingPermissions`, `isRateLimited`, `reason`, `classifyWrite`, `describeError`, `orThrow`, plus Effect `notFoundToUndefined`/`ignoreNotFound` in `dist/effect.d.ts`)
- Attachments and embeds: `dist/api/default/attachments.d.ts`, `dist/attachments.d.ts`, `dist/embeds.d.ts` (`client.attachments.download`, `stream` with `refreshOnExpiry` and transform options `width`/`height`/`format`/`quality`/`animated`/`download`/`effort`, `refreshUrls`, `MessageAttachmentFlags`, `EmbedMediaFlags`, `MessageEmbedTypes`, `MessageReferenceTypes`)
- Webhooks and OAuth2: `dist/api/default/webhooks.d.ts`, `dist/webhooks.d.ts`, `dist/api/default/webhook-client.d.ts`, `dist/api/default/oauth.d.ts` (`client.webhooks`, `parseWebhookUrl`, `createWebhookClient.fromUrl`, `WebhookClient.send` with `tts` and `wait: false`, `oauth`, `OAuthUser`, `OAuthClient.call`)
- Soundboard sounds: `dist/api/default/soundboard.d.ts`, `dist/soundboard.d.ts` (`client.soundboard`, `voiceChannelEffectSend`, `guildSoundboardSound*` events, HTTP 404 while the instance has its soundboard off)
- Community emoji and stickers: `dist/api/default/emojis.d.ts`, `dist/api/default/stickers.d.ts`, `dist/expressions.d.ts` (`ExpressionBase`, `GuildEmoji`/`GuildSticker` `nsfw`, `ExpressionMetadata`, reaction `sessionId`)
- Sharding, multi-host rate-limit coordination and multi-process supervision: `dist/sharding.d.ts`, `dist/rate-limit-coordinator.d.ts`, `dist/api/default/supervisor.d.ts`, `dist/default-supervisor.d.ts` (`fileSessionStore`, `createRateLimitCoordinatorServer`, `createHttpRateLimitCoordinator`, `supervisor` IPC, `restartChild`, `rollingRestart`)
- Logging, failure reports and observers: `dist/logging.d.ts`, `dist/failures.d.ts`, `dist/api/default/logging.d.ts`, `dist/observer.d.ts` (`RestObservation` `queuedMs`/`remaining`/`limit`/`resetAfterMs`, `RateLimitObservation.proactive`)
- Mentions, links, snowflakes, assets, text and colors: `dist/api/default/helpers.d.ts`, `dist/assets.d.ts` (`format` with `codeBlock`, `inlineCode`, `duration`, `stripMentions`, `links`, `snowflakes` with `tryCreatedAt`, `display`, `assets` and non-throwing `tryAssets` with `directMessageIcon`/`webhookAvatar`/`profileBadge`/`displayMemberBanner`/`AssetQualities`, `text` with `split` and its `keepCodeBlocks` option for long Markdown, and `truncate`, `colors`)
- Universal zero-dependency core and edge Fetch clients: `dist/core.d.ts` (`@neontechspace/fluxerly/core`: Zero-dependency constants, `calculatePermissions`, `calculatePermissionsForRoles`, `parseFluxerMarkdown`, `resolveMentions`, `renderCard`, `validateMessageInput`, `createPkcePair`, `createOAuthState`, `tryAssets`, `createInstanceTryAssets`, builders and pure helpers) and `dist/edge.d.ts` (`@neontechspace/fluxerly/edge`: Fetch-only `discoverEdgeInstance`, `createEdgeRestClient` with `responseType`, `createEdgeOAuthClient` with `clientAuthMethod`, `createEdgeWebhookClient`, re-exporting `/core`)
- Capability preflight and least-privilege invites: `dist/preflight.d.ts` (`@neontechspace/fluxerly/preflight`: `defineCapabilities`, `capabilitiesPermissions`, `capabilitiesInviteUrl`, `evaluatePreflight`, `preflightGuild`, `preflightGuildEffect`, `formatPreflightFix`)
- Persistent panels, reaction UI and echo suppression: `dist/panels.d.ts` (`@neontechspace/fluxerly/panels`: `createPanelIndex`, `syncPanel`, `syncPanelEffect`, `syncReactions`, `syncReactionsEffect` with `continueOnError`, `createReactionActionBar`, `createReactionActionBarEffect`, `createReactionRadio`, `createReactionRadioEffect`, `createEchoSuppressor`, `reactionEchoKey`)
- Budget-bounded bulk reads and lockout-safe channel overwrites: `dist/bulk.d.ts` (`@neontechspace/fluxerly/bulk`: `fetchMembersBatch`, `fetchMembersBatchEffect`, `fetchChannelsBatch`, `fetchChannelsBatchEffect` with `fallbackToIndividual`, `safeDenyChannelPermissions`, `restoreChannelPermissions`)
- Health probes and OpenTelemetry or Prometheus metrics: `dist/health.d.ts` (`@neontechspace/fluxerly/health`: `evaluateHealth`, `createHealthProbe`) and `dist/otel.d.ts` (`@neontechspace/fluxerly/otel`: `createMetricsObserver` with `snapshot`, `toPrometheus`, `bindMeter`, `attachDiagnostics`)
- Zero-network tests: `dist/testing.d.ts` (`@neontechspace/fluxerly/testing`) and `dist/effect-testing.d.ts` (`@neontechspace/fluxerly/effect/testing`: Including `runTestBot`, stateful `TestWorld`, `fixtures.decoded`, `createModelFixtures`, `createDryRunTransport`, `bot.turn()`, `rest.hold()`, `waitForHandled()`, `replay()`)

When declarations do not answer a question, consult the online AI docs (trust installed declarations if versions differ):

- Task index: https://fluxerly.neontechspace.com/docs/where-do-i.md
- Client method lists: https://fluxerly.neontechspace.com/docs/api/tasks-js.md, https://fluxerly.neontechspace.com/docs/api/tasks-effect.md and https://fluxerly.neontechspace.com/docs/api/tasks.md
- Error and log code catalogue (interactive matcher and Markdown): https://fluxerly.neontechspace.com/docs/codes/ and https://fluxerly.neontechspace.com/docs/codes.md
- Endpoint coverage map (Markdown): https://fluxerly.neontechspace.com/docs/api/endpoints.md
- Full guide index (names its SDK version on the first lines): https://fluxerly.neontechspace.com/docs/llms.txt

## Project requirements

- Calling `require()` fails with a message explaining that the SDK is ESM-only
- Running `node bot.ts` directly needs no build step. Type checking needs TypeScript 7 and `@types/node` (for example `"types": ["node"]`) for `AbortSignal` and disposable types. For direct execution on Node.js 22, use `try` / `finally` or `t.after` for cleanup. Native `await using` needs Node.js 24 or later
- A missing or blank token in `runBot` logs with a hint, sets exit code 1 and returns `ConfigurationError` instead of throwing
- Preserve the application's existing module and TypeScript settings when they work with the SDK. Report incompatibilities before proposing changes

## Build the bot

- Use command-context `ask` for direct replies to one prompt. Check the result reason before reading the answer. Use `commands.parseList` for a bounded list of arguments
- Review self-assignable sections with `client.guilds.previewSelfAssignableRoles` before applying an approved change with `client.guilds.applySelfAssignableRoles`. The lower-level setter replaces every section
- Treat unresolved batch member IDs as unknown. Request REST fallback for confirmed absence and check `observedAt` when freshness matters

- Bot runner: The `runBot` function accepts client settings, `events`, prefix `commands`, `setup`, `teardown` (runs once after `client.shutdown({ drainMs })` finishes) and `onError`. A non-undefined value returned from `setup` (or resolved Promise / Ok `Result` / Effect value) flows into `events`, `commands` and `teardown` as typed `state`. Default `setup` receives `(client, { signal })`, skips bot-authored messages (`ignoreBots: false` disables) and stops on SIGINT and SIGTERM (`processSignals: false` disables). Native Effect `runBot` also accepts `Config` tokens and `layer`, and handles signals only with `processSignals: true`
- Fatal reporting: The `runBot` function validates options before connecting and resolves only after shutdown and cleanup finish. Unreported runtime failures that stop the bot log once and set `process.exitCode = 1` (`reportFailure: false` disables both)
- Prefix commands: Configure `commands: { prefix, cooldownStore, guardFeedbackWindowMs, commands: { name: { arguments, guard, afterParse, cooldown, hidden, execute } } }`. Register command groups with `router.registerGroup({ name, guard, cooldown })` inside a `(router) => ...` callback or standalone `commands.create(...)`, and member commands inherit group guards and cooldowns. Standalone routers also provide `router.dispatch(client, message)`, `router.entries()` and `router.filterHelp(...)`
- Arguments and cooldowns: Arguments support `default` on `text`, `boolean`, `choice` and `custom`, `minLength`/`maxLength` on `text`, `aliases: "toggle"` on `boolean`, `caseInsensitive` on `choice`, `commands.parseQuoted(input, { allowUnmatchedQuotes: true })`, rest-argument `{ type: "text", rest: true, allowUnmatchedQuotes: true }` and case-insensitive duration units (`10M`, `1H30M`, `7D`). Cooldowns use `{ durationMs, per: "user" | "channel" | "guild" }`, and hidden commands still execute unless guarded. A custom `cooldownStore` implements atomic `claim(request)` and should also implement `releaseClaim(request, claim)`, so a command that its own cooldown refuses does not use up its group's cooldown
- Guards: Use `guards.guildOnly()`, `dmOnly()`, `channelOnly(idsOrResolver, { includeThreads, preferCache })`, `ownerOnly(ids?)`, `guildOwnerOnly()`, `requirePermissions(names)`, `requireBotPermissions(names)`, `requireRoles(roleIdsOrResolver, options?)`, combinators `guards.all(...)`, `guards.any(...)`, `guards.not(...)` and post-parse `canManage(argumentName, options?)` in `afterParse`. Built-in community guards narrow `context.message.guildId` to `string` across `afterParse`, `cooldown.key` and `execute`, and empty dynamic resolvers deny closed. The `canManage` guard passes a target that Fluxer confirms is not a member, so bans reach users who left, while kicks, timeouts and role changes still fail with `UNKNOWN_MEMBER`
- Manual clients and reactions: Register `client.on`, `client.onMany` (shared bounded per-key ordered queue across event types via `{ partition }`), `onReactionAdd(client, handler, { ignoreSelf })` (normalizes single and batched reaction additions into one handler) or `client.subscribe` (pass `{ includeContext: true }` for `{ payload, context }` entries) before `connect()` or `run()`. Use `reactions.matches` or `reactions.key` to compare Unicode emojis without `\ufe0f` mismatches, and pass the emoji from the event or `message.reactions` to `removeUserReaction`, `clearReaction` and `fetchReactionUsers`, because Fluxer stores both spellings as separate reactions. The `run()` method stays pending until close, and `shutdown()` closes permanently
- Cache profiles and snapshots: Configure `cache: "minimal" | "balanced" | "full"` (or `cache: { profile, totalMaxBytes, ... }`) for bounded presets, and restrict persisted snapshots with `cache.exportSnapshot({ kinds })`, `cache.snapshotStore.kinds` or `createFileCacheSnapshotStore(dir, { kinds })`
- Stream compression and hung handlers: Pass `gateway: { compress: "zstd-stream" }` for compressed gateway streams. Set `hungHandlerMs` in `HandlerOptions` on `client.on`, `client.onMany`, `router.attach` or a `runBot` event or command block to emit `events.handlerHung` warnings
- Startup timeouts: Startup allows 30 seconds plus 25 seconds once for the first Identify queue wait (reconnection allows 30 seconds plus 25 on Identify). Size process health checks for up to 55 seconds. Explicit `connection.startupTimeoutMs` or `connection.recovery.attemptTimeoutMs` sets a fixed deadline

## Errors and cleanup

- Error model: Expected runtime failures return `Err` in the default API or fail the Effect channel. Unexpected faults throw or reject `SdkDefect` (wrapping callback faults as `ApplicationError`), and invalid local options throw `ConfigurationError` synchronously. Call `client.shutdown()` in `finally` when owning a client
- Inspection helpers: Every SDK error extends `FluxerlyError` with `code`, `hint`, `details` and optional `cause`. Use `errors.inspect(error)` (frozen PII-free `ErrorSummary`), `errors.isMissingPermissions(error)`, `errors.isRateLimited(error)`, `errors.reason(error)`, `errors.classifyWrite(error)` (`"retry" | "rejected" | "uncertain"`), `errors.apiCode(error)`, `errors.status(error)`, `errors.requiredPermissions(error)`, `errors.isNotFound(error, resource?)` (including `"ban"` for `UNKNOWN_BAN`, noting hidden community channels also return HTTP 404 `UNKNOWN_CHANNEL`, with Effect `Cause` unwrapping), `errors.match(error, handlers)`, `errors.outcome(error)`, `errors.isRetryable(error)` and `errors.retryAfterMs(error)`. In the Effect API, pipe `notFoundToUndefined(resource?)` or `ignoreNotFound(resource?)` to handle 404s cleanly
- Structured fields: Read `error.hint`, `error.inputValidation` (`path`, `constraint`, `explanation`), `error.apiError` (`code`, `providerCode`, `validationErrors`), `error.details.requiredPermissions` and `error.details.streamUsed` instead of parsing message text
- Retry safety: Use `errors.classifyWrite(error)` or check `errors.outcome(error) === "notDispatched"`, which is the only proof a write was not sent. Never repeat a write whose outcome is `"unknown"` or `undefined` without checking Fluxer's current state first. Wait `errors.retryAfterMs(error)` before retrying when present, pass a fresh stream or bytes when `details.streamUsed` is true, and create a new client after a failed `client.run()`
- Readable output: Format any error or Effect `Cause` with `describeError(error)` or `describeError(error, { color: "auto" })`, and format failure reports with `report.describe({ color: "auto" })`
- Handler reporting: Do not wrap every handler in a catch that only logs. Return a `Result` or let errors propagate so the SDK routes them to `onError` or logs them once at Error
- Shutdown ownership: Keep shutdown in one place and close subscriptions, scheduled tasks (`close()` or `using` via `Symbol.dispose`) and collectors. Consume `AsyncIterable` iterators with `for await` and cancel pending reads via `signal`. Subscriptions registered after shutdown start closed with a Warn, and collectors report `ClientClosedError`

## Logging, error codes and diagnostics

Configure programmatic output before reproducing or diagnosing a problem so logs stay structured and free of terminal escapes

```sh
FLUXERLY_LOG_FORMAT=json FLUXERLY_DEBUG=rest,gateway node --env-file=.env bot.ts
FLUXERLY_LOG_COLOR=0 node --env-file=.env bot.ts
NO_COLOR=1 node --env-file=.env bot.ts
```

- Output modes: Set `FLUXERLY_LOG_FORMAT=json` for one JSON `LogRecord` per line on both streams. Set `FLUXERLY_LOG_COLOR=0` or non-empty `NO_COLOR=1` to strip ANSI from pretty output (empty `NO_COLOR=""` keeps color enabled, and `FORCE_COLOR=0` or `TERM=dumb` disables automatic color)
- Debug categories: Set `FLUXERLY_DEBUG=1` (or `true` or `*`) for all categories, or a comma-separated subset of the 10 categories: `lifecycle`, `gateway`, `rest`, `ratelimit`, `cache`, `events`, `commands`, `collectors`, `supervisor`, `sdk`
- Runtime control: Configure `logging: { level, categories, debug, format, sink, dedupe, crashFile }` at client creation, or adjust levels live with `client.logging.configure(...)`. Read `client.diagnostics().counters` for failure, drop, retry and reconnect totals. Leave `unsafe: { payloads: true }` off unless explicitly authorized for local debugging
- Key `LogRecord` fields: Match on `code`, `category`, `requestId` (correlates one REST request across attempts, retries, rate limits and payloads), `shardId`, `route`, `event`, `command`, `status`, `closeCode`, `delayMs` and `hint`
- Key `ErrorInfo` fields (`record.error` and `record.otherErrors`): Read `error.code`, `error.hint`, `error.retryable`, `error.retryAfterMs`, `error.validationErrors` (`path`, `providerCode`, `explanation`) and `error.details`
- Masking boundary: Records mask the bot token, Fluxer credential forms, common credential headers and keys (`secretAccessKey`, `privateKey`, `e2eeKey`, `codeVerifier`), signed URL parameters (`hm`, `X-Amz-Signature`) and URL user information, but not unlabelled custom secrets

First codes to search for in logs:

| Code                        | Meaning                                                                           | First place to check                                             |
| --------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `lifecycle.botFailed`       | The `runBot` function stopped on an unreported failure and set exit code 1        | `error.code`, `error.hint`, `error.retryable`                    |
| `lifecycle.connectionEnded` | A shard stopped permanently (bad token, shard close code or exhausted recovery)   | `closeCode`, `shardId`, `error.hint`                             |
| `rest.rejected`             | Fluxer rejected a token or permission (HTTP 401/403 or invalid webhook token 404) | `requestId`, `route`, `status`, `hint`, `fields.apiError`        |
| `rest.responseRejected`     | A 2xx Fluxer response did not match the SDK's expected shape                      | `requestId`, `route`, `status`, `fields.field`                   |
| `rest.busy`                 | Local REST queue or upload byte budget is full                                    | `fields.budget`, `fields.queuedRequests`, `hint`                 |
| `ratelimit.wait`            | A 429 response paused one request, its route or the whole client                  | `requestId`, `route`, `delayMs`, `fields.pause`, `fields.global` |
| `gateway.dispatchRejected`  | A gateway dispatch failed schema validation and was skipped                       | `shardId`, `fields.field`, `fields.dispatch`                     |
| `events.handlerFailed`      | An event handler threw, rejected or returned `Err` without `onError`              | `event`, `subscriptionId`, `error.code`, `error.hint`            |
| `events.dropped`            | A full subscription queue dropped an event under its overflow policy              | `event`, `subscriptionId`, `hint`                                |
| `commands.failed`           | A prefix command threw, rejected or returned `Err` without `onError`              | `command`, `error.code`, `error.hint`, `error.validationErrors`  |

Offline CLI diagnostics and code catalogues:

```sh
pnpm exec fluxerly codes rest.rejected --json
pnpm exec fluxerly doctor --offline --json --strict
pnpm exec fluxerly audit --json
pnpm exec fluxerly triage --print
pnpm exec fluxerly triage --json
pnpm exec fluxerly triage --log-only
cat bot.log | pnpm exec fluxerly triage --log - --print
pnpm exec fluxerly triage --run "node bot.ts" --timeout 60s
```

- Local offline lookup: Run `fluxerly codes [query] [--kind errors|logs|reasons|all] [--json]`
- Online code catalogue: https://fluxerly.neontechspace.com/docs/codes/

## Tests

- Test `runBot` bots with `createTestBot(bot)` from `@neontechspace/fluxerly/testing` (or `createTestBot` / `runTestBot` from `@neontechspace/fluxerly/effect/testing`), direct clients with `createTestClient`, read-only dry runs with `createDryRunTransport` and stateful multi-guild/persona suites with `createTestWorld(options?)`
- Upgraded `TestWorld`: Supports stateful CRUD routes (roles, channels, overwrites, pins, members, bans, threads), synthetic `auditLogs`, multi-guild seeding (`guilds`, `addGuild`, `getGuild`), `enforcePermissions`, `enforceCapabilities`, `syncGateway`, default opcode 8 member chunking and frozen `snapshot()` assertions
- World answers: Hidden channels return `UNKNOWN_CHANNEL`, deleted messages `UNKNOWN_MESSAGE` and a timed-out bot `COMMUNICATION_DISABLED`. Overwrites, categories, threads, forum tags, mentions, replies, attachments, nonces and webhooks follow Fluxer's rules. Rate limits are not simulated
- Webhooks in a world: Seed `createTestWorld({ webhooks: [{ id: "900" }] })`, read `world.webhooks.get("900")!.token`, and pass `transport: test.transport` to `createWebhookClient` or `fetch: test.transport.fetch` to `createEdgeWebhookClient`. Set `syncGateway: true` to receive their messages, and `ignoreBots: false` in `runBot` options, because webhooks count as bots
- Harness controls: `test.client`, `ready()`, `say(content, { persona })`, `turn(content, { persona })` (structured summary of replies, edits, deletions, reactions, role changes, channel edits, bans and kicks), `react(target, emoji, { persona })`, `emit(type, payload)`, `fixtures` and `fixtures.decoded` (`createModelFixtures`), `rest.respond(matcher, response)`, `rest.respondOnce(matcher, response)`, `rest.hold(matcher)`, `gateway.onCommand(matcher, handler)`, `waitForHandled(event, options?)`, `replay(events, options?)`, `requests()` (with `file.bytes()` and `file.text()`), `commands()`, `logs()`, `counters()`, `failures()`, `idle()` and `disconnect()`
- Run `fluxerly simulate bot.ts --script session.sim --strict --json` to distinguish delivered replies, rejected attempts and invalid steps. A step still running after 2 minutes fails the run, and its `stuck` field names the unfinished handlers and requests. Fix the handler, and pass `--timeout 5m` only when it really needs longer. Keep the report private. Only run scripts from trusted projects
- Check the result of each action. A rejected send or an unreadable response contributes no confirmed reply to `say()`, `react()` or `turn()`. Inspect `requests()` for attempts and their outcomes. Check `failures()` and errors handled by `onError` separately
- Test worlds enforce permissions with a non-administrator bot by default. Set `botPermissions` for the intended role. Check access with `world.permissionsFor(persona, channelId)` for the requester, staff and an unrelated ordinary member before closing a private channel
- Run `fluxerly audit --json` for static setup and permission checks. Pass `--script session.sim` only for trusted projects to include simulation. Check that the scenario exercised the intended actions and verify the resulting state. Use `fluxerly doctor --launch` separately to check required settings before connecting
- Test polls with `world.vote(message.id, [1], { persona: "member" })`. Bots cannot vote. Hidden results can omit both answer and voter IDs
- Interactive local testing: Run `fluxerly dev [entry]` for a local hot-reload visual playground and REST cost profiler on `127.0.0.1`, or `fluxerly simulate [entry]` for an offline terminal REPL with `:clock`, `:reload` and `:export [file]` to emit runnable `node:test` suites
- Message sends and edits without a `rest.respond` fixture receive an echoed message. Wait for requests with `route.next()` and for quiet work with `idle()` instead of sleeping
- Pass `timeoutMs` to waits that may never settle, or run with `node --test --test-timeout=10000 --test-force-exit`
- Unhandled handler or command failures without `onError` fail shutdown with `UnhandledTestFailuresError` unless inspected via `failures()`. Register `t.after(() => testBot.shutdown())` as soon as the harness is created in a Node.js test

## Before sending requests

- IDs: Keep IDs as decimal strings without leading zeros, at most `9223372036854775807` (gateway IDs must also be nonzero). Both `client.rest.call` and `client.rest.request` send params and bodies as given
- Message edits: Setting `content: null` clears message text. An edit without `flags` needs visible content, an embed or an attachment. To clear text alone, pass the message's current `flags` (except on voice notes, where supplying flags clears the voice-note flag)
- Outbound URLs: Embed URLs, link channel URLs and webhook avatar URLs must start with lowercase `http://` or `https://`, carry no credentials and name an IP or domain (hosted Fluxer requires a TLD)
- Attachments: Download `maxBytes` is required with no SDK ceiling. Use `client.attachments.download(attachment, { maxBytes })` for bytes or `client.attachments.stream(attachment, { maxBytes })` for large files (both support API-proxied attachments when `proxy_attachments_through_api` is enabled, multi-segment attachment filenames and media-proxy transform options `width`, `height`, `format`, `quality`, `animated`, `download` and `effort`)
- Caches: Check whether a method reads local cache or fetches from Fluxer. An entry absent from cache may still exist on Fluxer. Opt-in caches default off, and calling `getOrFetch` or `getAllOrFetch` coalesces concurrent cold fetches via per-client singleflight while returning cached values only when that cache is enabled. The `cache.users` category stores only public `User` fields even when `users.fetchSelf` returns `SelfUser`, `cache.directMessages` seeds from `READY.private_channels`, `cache.voiceStates` keys community (`guildId:connectionId`) and private-call (`dm:connectionId`) states, and `guildSync` refreshes or clears community caches like `guildCreate`/`guildDelete`
- Stage channels (`ChannelType.Stage`) are available unless `Guild.features` contains `GuildFeatures.StageChannelsDisabled`. The deprecated `GuildFeatures.StageChannels` has no effect. Disabled communities reject stage routes with `stageChannelsUnavailable`. Manage live stages with `client.stages` (`create`, `fetch`, `edit`, `delete`) and hand raises or speaker state with `client.voice.updateSelfState` and `client.voice.updateUserState`
- Multi-host scaling: Processes sharing one bot token need a shared `rest.rateLimitCoordinator` (`createRateLimitCoordinatorServer` + `createHttpRateLimitCoordinator`) and `sharding.identify` coordinator, because local rate-limit buckets stay process-local otherwise
- Context streams: Calling `client.subscribe(event, { includeContext: true })` delivers `{ payload, context }` pairs, while omitting `includeContext` yields bare event payloads
- Credentials and retries: Keep tokens out of logs, fixtures and reports. Pass a fresh `AbortSignal` or `timeoutMs` on waits. Cancellation never undoes a dispatched write, and uncertain writes (`errors.outcome(error) === "unknown"`) must reconcile remote state before retrying

## Finish with evidence

- Typecheck the application's actual imports and changed code against the installed package
- Verify success, expected failure and cleanup through the public API using the testing entry points
- Run live checks only against explicitly authorized targets and clean up test-owned resources
- Verify the full requested outcome rather than stopping at a 2xx send response, and report anything that could not be verified

## Only for native Effect applications

- Version range: Use an Effect 4 release matching `peerDependencies.effect` in the installed SDK's `package.json` (Effect 3 and Effect 4 prereleases are unsupported)
- Execution and scopes: Effects describe work without running it. Compose with `yield*` inside `Effect.gen`, keep clients and collectors inside an open `Scope` (`Effect.scoped` or `FluxerClient.layer` / `FluxerClient.layerConfig`), and never return a client or collector from a closed scope

```ts
import { Effect } from "effect"
import { createClient } from "@neontechspace/fluxerly/effect"

export function sendOnce(token: string, channelId: string, content: string) {
    const program = Effect.scoped(
        Effect.gen(function* () {
            const client = yield* createClient({ token })
            const sent = yield* client.messages.send(channelId, content)
            return sent.id
        }),
    )
    return Effect.runPromise(program)
}
```

- Native `runBot`: Handlers return Effects, `setup(client)` runs in the bot's `Scope` and its produced value flows into events, commands and `teardown` as typed `state` (matching `examples/starter/bot-effect.ts`). The `token` option also accepts an Effect `Config` (such as `Config.Redacted("FLUXER_BOT_TOKEN")`), `layer` builds an Effect `Layer` for the bot run, and `processSignals: true` enables signal handling when not using `NodeRuntime.runMain`
- Layers, combinators and credentials: `FluxerClient.layer(options)` and `FluxerClient.layerConfig({ token: Config.Redacted("FLUXER_BOT_TOKEN"), shutdownDrainMs: 10_000 })` build the service without connecting and optionally drain on scope close. The `createClient`, `createWebhookClient`, `oauth.create` and `supervisor` functions accept `Redacted.Redacted<string>` credentials directly, `sharding.sessions` / `sharding.identify` accept Effect-native stores and coordinators, `FluxerlyError` instances can be yielded directly with `yield*` inside `Effect.gen`, and `notFoundToUndefined` / `ignoreNotFound` convert HTTP 404s cleanly
- Native tests: Use `runTestBot(bot, (test) => ..., { layer, world })` or `createTestBot` / `createTestClient` / `FluxerTestClient.layer` from `@neontechspace/fluxerly/effect/testing`, with Effect-returning responders on `rest.respond`, `rest.respondOnce` and `gateway.onCommand`
- Native logging: Native logs route through the program's Effect logger with `fluxerly.*` annotations (`fluxerly.code`, `fluxerly.hint`, `fluxerly.requestId`, `fluxerly.error.*`, `fluxerly.otherErrors.*`)
- Re-execution: Re-running an Effect can repeat a remote write. Handle typed failures separately from defects and interruption, and check declarations rather than assuming every member is an Effect

## Advanced

- Command routers: Create standalone routers with `commands.create` and call `attach` on a client or invoke `router.dispatch(client, message)` directly. Router options and methods support `use` middleware, `onReject: "reply"`, `guardFeedbackWindowMs`, `mentionPrefix`, `cooldowns: { maxEntries }`, `router.entries()`, `router.help({ prefix, maxLength })` (with optional `command`) and async `router.filterHelp(...)`, while command execution contexts provide `help()` (including focused `help({ command })`), `sendHelp()`, `confirm(prompt, options?)` and `paginate(pages)`
- Event middleware: Call `client.use(middleware)` to wrap later `on` and `onMany` handlers
- Voice signaling and stages: Use `client.voice` (`join`, `joinAndWait`, `leave`, `leaveCall`, `disconnectAll`, `updateState` supporting both community channels and private calls with `guildId: null` on shard 0 plus `viewerStreamKeys`/`latitude`/`longitude`/`isMobile`/`p2p`/`fluxerVoice`, `isGuildSynced`, `getRegions`, opt-in `cache.voiceStates` lookups, `fetchSelfState`, `fetchUserState`, `updateSelfState`, `updateUserState`) and `client.stages` (`create`, `fetch`, `edit`, `delete`) alongside `VoiceState` (`guildId: string | null`), `GuildVoiceState`, `CallVoiceState`, `PreviousSnapshots.voiceStateUpdate`, stage events, `gateway.e2eeCapable` and opcode 12 `gatewayError` events while keeping `gateway.ignoredEvents: "auto"`
- Live audio today: Fluxerly covers voice signaling, states, caches and stage APIs only, with no LiveKit audio transport. Bots needing live media pass the typed `voiceServerUpdate` grant to their own media client. On channels Fluxer moved to its own voice system a join fails with `VOICE_E2EE_REQUIRED`, and retrying does not help. Pass `fluxerVoice: true` only when the bot's media client speaks QUIC and DAVE version 2, and check `fluxerVoice` on the grant before connecting, since such a client is not a LiveKit client
- Raw REST: Check dedicated SDK methods first because raw helpers skip runtime response validation. Use `client.rest.call("METHOD /path/{param}", { params, query, body })` for typed bot routes, `oauthClient.call(accessToken, "METHOD /path/{param}", ...)` for typed OAuth2 routes and `client.rest.request({ method, path })` for unlisted routes
- Raw gateway and opcodes: Use `client.gateway.requestForumUnreads`, `updateSubscriptions` (Opcode 14 across all 12 fields including `syncNonce`, `memberListOps`, `stageAudience` and `stageWatch`, passing `{ [channelId]: [] }` to unsubscribe because `{}` is rejected locally, with decoded replies on `guildSync`, `guildMemberListUpdate`, `threadMemberListUpdate` and `stageAudienceListUpdate`), `getReadyInfo`, `getSessionId` and `send` (with `GatewayOpcode`, `GatewayCloseCode` and `IdentifyFlags`). Listen to `shardReady`, `rateLimited` and raw dispatches via `client.on("raw", (dispatch) => ...)`, noting `dispatch.s` is `number | null` and narrowing on `dispatch.documented` and `dispatch.t`

## Keep this guide in the project

Run `npx --no fluxerly agents`, `pnpm exec fluxerly agents` or `bunx --no-install fluxerly agents` in the application folder to add or refresh the Fluxerly rules section in `AGENTS.md`

Installed `fluxerly` CLI commands:

- **Init** (`fluxerly init [dir]`): Scaffold a runnable bot project without replacing existing files, with interactive template and example selection (`--template js|ts|effect`, `--example starter|small-bot|moderation|reaction-roles|tickets|welcome`, `--dir <folder>`, `--pm npm|pnpm|bun`, `--no-install`)
- **Agents** (`fluxerly agents`): Sync, check or print agent rules and tool-specific instruction files (`--dir <folder>`, `--target agents|skill|cursor|claude|gemini|copilot|all`, `--check`, `--print`)
- **Audit** (`fluxerly audit [entry] --json`): Check test setup and local invite permissions without credentials. Pass `--script <file>` to run a trusted bot locally and include a strict simulation report
- **Doctor** (`fluxerly doctor`): Run offline static checks (monorepo-aware across ancestor `node_modules` and `tsconfig.json` `extends`) on Node.js, ESM, TypeScript 7, `@types/node`, Effect, `AGENTS.md`, `.gitignore` and `.env` without printing secrets (`--dir <folder>`, `--json`, `--strict`). Choose `--offline` to skip credentials or `--launch` to check required settings. Compare a saved JSON report with `--compare before.json` in the same mode or check one folder per line with `--projects bots.txt`
- **Verify** (`fluxerly verify`): Run one opt-in read-only credential and gateway discovery check using `FLUXER_BOT_TOKEN` (`--dir <folder>`, `--instance <url>`, `--timeout <duration>`, `--json`)
- **Simulate** (`fluxerly simulate [entry]`): Use `:why` to inspect the last routing decision and `:expect reply "Pong!"` after a message to check one delivered reply. Run a bot in an offline terminal simulator with `:clock`, `:reload` and `:export [file]` to emit runnable `node:test` suites (`--dir <folder>`, `--mode auto|default|effect`, `--persona owner|moderator|member|dm`, `--script <file>`, `--timeout <duration>`, `--strict`, `--json`, `--export <file>`, `--debug`)
- **Dev** (`fluxerly dev [entry]`): Start a local hot-reload visual playground and REST cost profiler on `127.0.0.1` (`--dir <folder>`, `--port <number>`, `--mode auto|default|effect`, `--persona owner|moderator|member|dm`, `--debug`, `--no-open`)
- **Codes** (`fluxerly codes [query]`): Look up SDK error codes, operation reasons and log codes offline (`--kind errors|logs|reasons|all`, `--json`)
- **Triage** (`fluxerly triage [problem]`): After a crash, `--log-only` reads the newest file in `.fluxerly/crashes`, which `runBot` and supervised children write with the masked error and the last 200 log records. Read a log locally with `--log night.log --log-only` or a saved permission report with `--preflight access.json`. Agent handoff requires an explicit selection. For project evidence, emit a redacted triage brief (`--agent antigravity|claude|codex|opencode|t3code|other`, `--model <id>`, `--dir <folder>`, `--log <file|->`, `--run <command>`, `--debug <categories>`, `--timeout <duration>`, `--out <file>`, `--print`, `--json`)
- **Invite** (`fluxerly invite <applicationId>`): Build a Fluxer bot installation URL offline from permission names, a decimal bitfield or least-privilege inspection of a bot and local imports (`--permissions <value>`, `--from <file>`, `--instance <url>`). Omit the application ID for `--from bot.ts --check --json`
