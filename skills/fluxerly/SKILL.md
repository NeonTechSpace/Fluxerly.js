---
name: fluxerly
description: Build, configure, diagnose and test Fluxer bots with @neontechspace/fluxerly (Fluxerly.js) in JavaScript, TypeScript or Effect on Node.js
---

# Fluxerly.js bot skill

Use this skill when building, updating, diagnosing or testing a Fluxer bot or application with `@neontechspace/fluxerly` (Fluxerly.js)

## Requirements

- Runtime: Node.js 22 (22.22.2+), 24 (24.15.0+) or 26 (26.13.0+), ESM-only (`"type": "module"` in `package.json`)
- TypeScript: Node.js runs `.ts` directly without building. Type checking requires TypeScript 7 and `@types/node`
- Entry points: `@neontechspace/fluxerly`, `@neontechspace/fluxerly/effect`, `@neontechspace/fluxerly/testing`, `@neontechspace/fluxerly/effect/testing` and opt-in subpath entry points (`/core`, `/edge`, `/preflight`, `/panels`, `/bulk`, `/health`, `/otel`). Never import from `dist` or `src`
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

Run offline project verification, code lookup, local playground, opt-in credential verification, offline bot simulation, redacted triage, agent instruction sync and invite URL generation:

```sh
pnpm exec fluxerly doctor --dir my-bot --offline --json --strict
pnpm exec fluxerly audit --dir my-bot --json
pnpm exec fluxerly codes rest.rejected --json
pnpm exec fluxerly dev bot.ts
pnpm exec fluxerly verify --dir my-bot
pnpm exec fluxerly simulate bot.ts
pnpm exec fluxerly triage --print
pnpm exec fluxerly triage --json
pnpm exec fluxerly triage --log-only
cat bot.log | pnpm exec fluxerly triage --log - --print
pnpm exec fluxerly triage --run "node bot.ts" --timeout 60s
pnpm exec fluxerly agents --dir my-bot --target all
pnpm exec fluxerly agents --check
pnpm exec fluxerly invite <applicationId> --permissions ViewChannel,SendMessages,ReadMessageHistory
pnpm exec fluxerly invite <applicationId> --from bot.ts
# Pass --help to any subcommand for full flags and options
```

Keep `FLUXER_BOT_TOKEN` in `.env` (never in code, logs or commits) and start with `node --env-file-if-exists=.env bot.ts` (or `bot.js`)

## Non-negotiable SDK rules

1. Import only from `@neontechspace/fluxerly`, `@neontechspace/fluxerly/effect`, `@neontechspace/fluxerly/testing`, `@neontechspace/fluxerly/effect/testing` or the opt-in subpath entry points (`/core`, `/edge`, `/preflight`, `/panels`, `/bulk`, `/health`, `/otel`), never from `dist` or `src`
2. Use `defineBot` and `runBot` for bots, starting only under `if (import.meta.main)` so tests can import `bot` without connecting. Use `createClient({ token })` only for manual lifecycle control
3. In the default API, every network call returns `ResultAsync`. Always `await` and check `result.isErr()`, unwrap with `await orThrow(...)`, or return the `ResultAsync` from a handler so the SDK reports expected failures
4. Read the bot token from `process.env.FLUXER_BOT_TOKEN` and never hardcode or log it
5. Use only methods declared in `node_modules/@neontechspace/fluxerly/dist/api/default/*.d.ts` (or `dist/api/effect/*.d.ts` and the subpath declarations)
6. Test every bot behavior with `createTestBot` and `createTestWorld` from `@neontechspace/fluxerly/testing` (or `createTestBot`, `runTestBot` and `createTestWorld` from `@neontechspace/fluxerly/effect/testing`) before running live
7. Diagnose failures with `FLUXERLY_LOG_FORMAT=json`, `fluxerly codes`, `fluxerly doctor --offline --json --strict`, `fluxerly simulate` and `fluxerly triage --print`, matching on `LogRecord.code` and `ErrorInfo` fields rather than log prose

## Patterns that do not exist in Fluxerly

- No `new Client()` or `client.login(token)`: Use `runBot({ token, ...bot })`, or `createClient({ token })` followed by `client.run()`
- No intents: Fluxer delivers events by permissions, visibility and subscriptions (member presence updates use `client.presence.setMembers`)
- No slash commands or interactions: Commands are prefix commands under `runBot({ commands: { prefix, commands } })`
- Messages and channels are read-only data without methods: No `message.reply()`, `message.delete()` or `channel.send()`. Use handler `{ reply }` or `client.messages.send(channelId, content)`
- Event handlers in `runBot` receive a context object `{ message, reply, client, signal }`, not a bare message
- Bot authors use `message.author.isBot`, not `message.author.bot` (`runBot` already skips bot messages unless `ignoreBots: false`)
- Communities are named guilds in SDK identifiers such as `guildId`
- Voice signaling and stages only, no LiveKit audio transport: Use `client.voice` for gateway voice signaling (community channels and private calls with `guildId: null` on shard 0) and `client.stages` for live stage channels, passing the typed `voiceServerUpdate` grant to a custom media client. A join to a channel on Fluxer's new voice system fails with `VOICE_E2EE_REQUIRED` unless it passes `fluxerVoice: true`, which needs a media client that speaks QUIC and DAVE version 2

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

### Bot lifecycle, commands and guards

- Use command-context `ask` for direct replies to one prompt. Check the result reason before reading the answer. Use `commands.parseList` for a bounded list of arguments
- Review self-assignable sections with `client.guilds.previewSelfAssignableRoles` before applying an approved change with `client.guilds.applySelfAssignableRoles`. The lower-level setter replaces every section
- Treat unresolved batch member IDs as unknown. Request REST fallback for confirmed absence and check `observedAt` when freshness matters

- **Setup state and lifecycle:** A non-undefined value returned from `setup` flows into `events`, `commands` and `teardown` as typed `state`. The `runBot` function runs `teardown` once after `client.shutdown({ drainMs })`, skips bot messages (`ignoreBots: false` disables), stops on SIGINT and SIGTERM (`processSignals: false` disables), logs fatal failures once and sets exit code 1
- **Events and reactions:** Use `onReactionAdd(client, handler, { ignoreSelf })` for unified single and batched reaction additions, `client.onMany(events, handler, { partition })` for shared per-key ordered queues, `client.subscribe(event, { includeContext: true })` for `{ payload, context }` streams and `HandlerOptions.hungHandlerMs` for `events.handlerHung` warnings
- **Command routers and parsing:** Standalone routers support `router.dispatch(client, message)`, `router.entries()`, `router.filterHelp(...)`, `router.registerGroup` (inline `guard` and `cooldown`), `cooldownStore`, `guardFeedbackWindowMs`, boolean `aliases: "toggle"`, `commands.parseQuoted(input, { allowUnmatchedQuotes: true })`, rest-argument `{ type: "text", rest: true, allowUnmatchedQuotes: true }`, `default` values, `minLength`/`maxLength`, `caseInsensitive` choices and duration units (`10M`, `1H30M`, `7D`). Context provides `help()`, `sendHelp()`, `confirm()`, `paginate()`, `client` and `signal`
- **Guards:** Use `guards.guildOnly()`, `dmOnly()`, `channelOnly(idsOrResolver, { includeThreads, preferCache })`, `ownerOnly(ids?)`, `guildOwnerOnly()`, `requirePermissions(names)`, `requireBotPermissions(names)`, `requireRoles(roleIdsOrResolver, options?)`, `guards.all`/`any`/`not` and post-parse `canManage(argumentName, options?)` in `afterParse`. Community guards narrow `context.message.guildId` to `string`, and empty dynamic resolvers deny closed. The `canManage` guard passes a target that Fluxer confirms is not a member, so bans reach users who left

### Builders, helpers and client operations

- **Builders and limits:** Pass `MessageBuilder` (`.from()`, `.clone()`, `.tts()`, `.nonce()`, `.suppressEmbeds()`, `.suppressNotifications()`, `addEmbeds`) directly to sends and replies, and use `EmbedBuilder` (`.from()`, `.clone()`, `.image()`, `.thumbnail()`, `.footer()`), `AllowedMentions.none` (also for edits whose text comes from users, because an edit without `allowedMentions` stores and highlights mentions without notifying), `MessageLimits` and `EmbedLimits`
- **Long text:** A message holds 4,000 characters (`MessageLimits.content`). Split longer Markdown, logs or model output with `text.split(content, { maxLength: MessageLimits.content, keepCodeBlocks: true })` and send the pieces in order, skipping blank ones. Code blocks that are cut close and open again. Never slice text by hand. Show untrusted text as code with `format.codeBlock` or `format.inlineCode` instead of adding backticks by hand, and put no bold or other marks around inline code
- **Pure domain helpers:** Use `reactions` (`matches`, `key` and `normalizeUnicode` ignore `\ufe0f`, while `parse`, `encode` and reaction requests keep it, because Fluxer stores both spellings as separate reactions), `format` (`codeBlock`, `inlineCode`, `duration`, `stripMentions`, mentions, timestamps), `snowflakes` (`tryCreatedAt`, `boundary`, `shardFor`), `permissionBits` (`overwrite`, `isName`, `isEmptyOverwrite`, `overwriteSatisfies`), `calculatePermissionsForRoles`, `hierarchy` (`compareDisplay`, `sort`, `isEveryoneRole`, `partitionManageableRoles`), `sortChannels`, `groupChannelsByCategory`, `guildFeatures` (`toggles`, `patch`), `auditLogChanges` (`roleDiff`, `permissionDiff`, `overwriteTarget`), `links`, `display`, `assets`, `text` and `colors` (keep IDs as decimal strings)
- **Attachments, collectors and reads:** Use `client.attachments.download(attachment, { maxBytes })` or `client.attachments.stream(attachment, { maxBytes })` (with `refreshOnExpiry` and media-proxy transforms), `client.messages.collect`/`collectReactions`/`confirm`, `client.channels.getAllOrFetch`/`getChildThreads`, `client.members.edit`/`getOrFetchSelf`/`fetchCanManage`/`fetchCanManageBoth`, `client.permissions.calculateForRoles`/`fetchSnapshot`, `client.users.getOrFetchSelf`/`fetchSelf`/`checkTag`/`fetchProfile`, `client.directMessages.openGroup`, `client.gifts.fetch`, `client.instance.fetchExperiments`/`fetchBadges`, `client.application.fetch`/`fetchPublic`, `client.presence.set(input, { force })`, `parseWebhookUrl`/`createWebhookClient.fromUrl` and `oauth`
- **Caching, compression and scaling:** Configure `cache: "minimal" | "balanced" | "full"` (or `cache: { profile, totalMaxBytes, ... }`), restrict snapshots with `cache.exportSnapshot({ kinds })` and `snapshotStore.kinds`, use singleflight `getOrFetch` / `getAllOrFetch` / `getOrFetchSelf`, `gateway: { compress: "zstd-stream" }`, `createFileCacheSnapshotStore`, `createRateLimitCoordinatorServer` / `createHttpRateLimitCoordinator` and `supervisor` IPC (`broadcast`, `requestForGuild`, `restartChild`, `rollingRestart`, `watchdogMs`)
- **Voice, stages and gateway subscriptions** include `client.stages` (available unless the community has `STAGE_CHANNELS_DISABLED`), `client.voice` (`join`, `joinAndWait`, `leave`, `leaveCall`, `disconnectAll`, `updateState`, `isGuildSynced`, `getRegions`, `cache.voiceStates`, stage voice REST), `PreviousSnapshots.voiceStateUpdate` and `client.gateway` (`fetchBot`, `getReadyInfo`, `getSessionId`, `requestForumUnreads`, `updateSubscriptions` Opcode 14 with `{ [channelId]: [] }` unsubscribe)

### Opt-in subpath entry points

- **Universal core (`/core`):** Zero-dependency constants, `calculatePermissions`, `calculatePermissionsForRoles`, `parseFluxerMarkdown`, `resolveMentions`, `renderCard`, `validateMessageInput`, `createPkcePair`, `createOAuthState`, builders and pure helpers for Node.js, Workers, Convex, Deno, Bun and browsers
- **Edge Fetch clients (`/edge`):** Re-exports `/core` plus Web-standard Fetch-only `discoverEdgeInstance`, `createEdgeRestClient`, `createEdgeOAuthClient` and `createEdgeWebhookClient` with zero Node built-ins or shared cross-request I/O state
- **Capability preflight (`/preflight`):** Declarative manifests and auditing with `defineCapabilities`, `capabilitiesPermissions`, `capabilitiesInviteUrl`, `evaluatePreflight`, `preflightGuild`, `preflightGuildEffect` and `formatPreflightFix`
- **Panels and reaction UI (`/panels`):** Idempotent panels and reaction controls with `createPanelIndex`, `syncPanel`, `syncPanelEffect`, `syncReactions`, `syncReactionsEffect`, `createReactionActionBar`, `createReactionActionBarEffect`, `createReactionRadio`, `createReactionRadioEffect`, `createEchoSuppressor` and `reactionEchoKey`. In a radio, give a role in `onSelect` and take it back in `onDeselect` instead of in a `messageReactionRemove` handler. Subscribe it with `attach`, or pass the event context on when calling `handle` and `handleRemove`. In `syncPanel`, read the saved message ID inside `loadMessageId`, so overlapping syncs of one panel keep one message
- **Bulk reads and safe overwrites (`/bulk`):** Budget-bounded `fetchMembersBatch`, `fetchMembersBatchEffect`, `fetchChannelsBatch`, `fetchChannelsBatchEffect` and self-lockout-safe `safeDenyChannelPermissions` / `restoreChannelPermissions`
- **Health probes (`/health`):** PII-free liveness and readiness evaluation via `evaluateHealth` and a local HTTP probe server via `createHealthProbe` (bound to `127.0.0.1` by default)
- **Metrics and OpenTelemetry (`/otel`):** Zero-dependency `createMetricsObserver` with `snapshot()`, `toPrometheus()`, `bindMeter(meter)` and `attachDiagnostics(client)`

## Zero-network bot test

```ts
import assert from "node:assert/strict"
import { test } from "node:test"
import { createTestBot } from "@neontechspace/fluxerly/testing"
import { bot } from "./bot.ts"

test("commands answer as expected", async (t) => {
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
```

- Stateful `TestWorld`: Supports role/channel/member/overwrite/pin/ban/thread CRUD routes, synthetic `auditLogs`, multi-guild seeding (`guilds`, `addGuild`, `getGuild`), `enforcePermissions`, `enforceCapabilities`, `syncGateway`, default opcode 8 member chunking and frozen `snapshot()` assertions
- World answers: Hidden channels return `UNKNOWN_CHANNEL`, deleted messages `UNKNOWN_MESSAGE` and a timed-out bot `COMMUNICATION_DISABLED`. Overwrites, categories, threads, forum tags, mentions, replies, attachments, nonces and webhooks follow Fluxer's rules. Rate limits are not simulated
- Webhooks in a world: Seed `createTestWorld({ webhooks: [{ id: "900" }] })`, read `world.webhooks.get("900")!.token`, and pass `transport: test.transport` to `createWebhookClient` or `fetch: test.transport.fetch` to `createEdgeWebhookClient`. Set `syncGateway: true` to receive their messages, and `ignoreBots: false` in `runBot` options, because webhooks count as bots
- Controls: `createTestWorld`, `createDryRunTransport`, `runTestBot` (Effect), `ready()`, `say(content, { persona })`, `turn(content, { persona })`, `react(target, emoji, { persona })`, `emit()`, `fixtures` and `fixtures.decoded` (`createModelFixtures`), `rest.respond()`, `rest.respondOnce()`, `rest.hold()`, `gateway.onCommand()`, `waitForHandled()`, `replay()`, `requests()` (`file.bytes()` / `file.text()`), `commands()`, `logs()`, `counters()`, `failures()`, `idle()`, `disconnect()` and `clock: "manual"` with `advance(ms)`
- Run `fluxerly simulate bot.ts --script session.sim --strict --json` to distinguish delivered replies, rejected attempts and invalid steps. A step still running after 2 minutes fails the run, and its `stuck` field names the unfinished handlers and requests. Fix the handler, and pass `--timeout 5m` only when it really needs longer. Keep the report private. Only run scripts from trusted projects
- Check the result of each action. A rejected send or an unreadable response contributes no confirmed reply to `say()`, `react()` or `turn()`. Inspect `requests()` for attempts and their outcomes. Check `failures()` and errors handled by `onError` separately
- Test worlds enforce permissions with a non-administrator bot by default. Set `botPermissions` for the intended role. Check access with `world.permissionsFor(persona, channelId)` for the requester, staff and an unrelated ordinary member before closing a private channel
- Run `fluxerly audit --json` for static setup and permission checks. Pass `--script session.sim` only for trusted projects to include simulation. Check that the scenario exercised the intended actions and verify the resulting state. Use `fluxerly doctor --launch` separately to check required settings before connecting
- Test polls with `world.vote(message.id, [1], { persona: "member" })`. Bots cannot vote. Hidden results can omit both answer and voter IDs
- Interactive local testing: Run `fluxerly dev bot.ts` for a local hot-reload visual playground and REST cost profiler, or `fluxerly simulate bot.ts` for an offline REPL with `:clock`, `:reload` and `:export`
- Run tests with a timeout and forced exit: `node --test --test-timeout=30000 --test-force-exit`

## Results, error handling and raw access

```ts
import { createClient, describeError, errors, orThrow, type Attachment } from "@neontechspace/fluxerly"

export async function sendAndInspect(channelId: string, attachment: Attachment) {
    const client = createClient({ token: process.env.FLUXER_BOT_TOKEN })
    try {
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
    } finally {
        await client.shutdown()
    }
}
```

- Inspect failures with `errors.inspect(error)` (frozen PII-free `ErrorSummary`), `errors.isMissingPermissions(error)`, `errors.isRateLimited(error)`, `errors.reason(error)`, `errors.classifyWrite(error)` (`"retry" | "rejected" | "uncertain"`), `errors.apiCode(error)`, `errors.status(error)`, `errors.requiredPermissions(error)`, `errors.isNotFound(error, resource?)` (including `"ban"` for `UNKNOWN_BAN`, noting hidden community channels also return HTTP 404 `UNKNOWN_CHANNEL`, with Effect `Cause` unwrapping), `errors.isRetryable(error)`, `errors.retryAfterMs(error)`, `errors.outcome(error)` and `errors.match(error, handlers)`
- Retry safety: Use `errors.classifyWrite(error)` or check `errors.outcome(error)`. Never repeat a write whose `errors.outcome(error)` is `"unknown"` or `undefined` without checking Fluxer's state first. Wait `errors.retryAfterMs(error)` when present, use a fresh stream or bytes when `details.streamUsed` is true, and create a new client after a failed `client.run()`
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
| `ratelimit.wait`            | A 429 response paused one request, its route or the whole client                  | `requestId`, `route`, `delayMs`, `fields.pause`, `fields.global` |
| `gateway.dispatchRejected`  | A gateway dispatch failed validation and was skipped                              | `shardId`, `fields.field`, `fields.dispatch`                     |
| `events.handlerFailed`      | An event handler failed without `onError`                                         | `event`, `subscriptionId`, `error.code`, `error.hint`            |
| `events.dropped`            | A full subscription queue dropped an event                                        | `event`, `subscriptionId`, `hint`                                |
| `commands.failed`           | A prefix command failed without `onError`                                         | `command`, `error.code`, `error.hint`, `error.validationErrors`  |

Offline diagnostics and catalogues:

- When a CLI command with `--json` exits 1, read `error` on stdout before looking for command-specific fields. Keep the selected `--dir` when following repair commands
- Use `doctor --offline --strict --compare before.json` with a baseline from the same mode or `--projects bots.txt` for one folder per line
- Use `:why` after silence and `:expect reply "Pong!"` immediately after a message. Exported tests use the intended reply. Keep deliberate injected faults separate from unexpected failures
- After a crash, read the newest file in `.fluxerly/crashes` with `triage --log-only`. Read logs with `triage --log night.log --log-only` or saved permission findings with `triage --preflight access.json`. Both skip project checks and agents. Piped input never chooses an agent
- Start triage with `evidence` and the detected code actions. The `env-file` check only reports file presence. Use `doctor --launch` for local credential checks when authorized
- Check `node-engine` and `sdk-version` for incompatible project ranges and `source-scan` for incomplete import coverage. In simulation failures, `source` points to the application and `line` to the replay script
- CLI: `fluxerly codes [query] [--kind errors|logs|reasons|all] [--json]`, `fluxerly doctor --offline --json --strict`, `fluxerly triage --print`, `fluxerly triage --json`, `fluxerly triage --log - --print` and `fluxerly triage --run "..." --timeout 60s`
- Online catalogue: https://fluxerly.neontechspace.com/docs/codes/

## Effect entry point

Import `@neontechspace/fluxerly/effect` when using Effect 4 (within `peerDependencies.effect`). Compose with `Effect.gen` and `yield*`, keep clients in `Effect.scoped` or `FluxerClient.layer` / `FluxerClient.layerConfig`, pass `Config` tokens, `layer`, typed `setup` state or `processSignals: true` to native `runBot`, pipe `notFoundToUndefined` / `ignoreNotFound` for 404s, yield `FluxerlyError` directly in `Effect.gen`, and test with `runTestBot` or `createTestBot` from `@neontechspace/fluxerly/effect/testing` (`dist/effect-testing.d.ts`):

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

Read installed declarations first under `node_modules/@neontechspace/fluxerly/agents/AGENTS.md`, `dist/api/default/*.d.ts`, `dist/api/effect/*.d.ts`, `dist/core.d.ts`, `dist/edge.d.ts`, `dist/preflight.d.ts`, `dist/panels.d.ts`, `dist/bulk.d.ts`, `dist/health.d.ts`, `dist/otel.d.ts`, `dist/testing.d.ts` and `dist/effect-testing.d.ts`. Online AI docs live at:

- [Task index](https://fluxerly.neontechspace.com/docs/where-do-i.md)
- [Error and log codes (interactive matcher)](https://fluxerly.neontechspace.com/docs/codes/) and [Markdown catalogue](https://fluxerly.neontechspace.com/docs/codes.md)
- [Endpoint coverage map (Markdown)](https://fluxerly.neontechspace.com/docs/api/endpoints.md)
- [JS/TS client methods by task](https://fluxerly.neontechspace.com/docs/api/tasks-js.md)
- [Effect client methods by task](https://fluxerly.neontechspace.com/docs/api/tasks-effect.md)
- [Every client method by task](https://fluxerly.neontechspace.com/docs/api/tasks.md)
- [Condensed API reference](https://fluxerly.neontechspace.com/docs/llms-reference.txt)
- [Docs index](https://fluxerly.neontechspace.com/docs/llms.txt) and [all guides](https://fluxerly.neontechspace.com/docs/llms-full.txt)
