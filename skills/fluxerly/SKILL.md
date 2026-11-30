---
name: fluxerly
description: Build, configure and test Fluxer bots with @neontechspace/fluxerly (Fluxerly.js) in JavaScript, TypeScript or Effect on Node.js
---

# Fluxerly.js bot skill

Use this skill when building, updating or debugging a Fluxer bot or application with `@neontechspace/fluxerly` (Fluxerly.js)

## Requirements

- Runtime: Node.js 26.13 or newer, ESM only (`"type": "module"` in `package.json`)
- TypeScript: Node.js runs `.ts` directly without building. Type checking requires TypeScript 7 and `@types/node`
- Entry points: `@neontechspace/fluxerly`, `@neontechspace/fluxerly/effect`, `@neontechspace/fluxerly/testing` and `@neontechspace/fluxerly/effect/testing`. Never import from `dist` or `src`
- Native Effect API (`@neontechspace/fluxerly/effect`): Effect 4 matching the installed package's `peerDependencies.effect` range

## Fast start and CLI commands

Install or scaffold a runnable bot project with tests:

```sh
npm install @neontechspace/fluxerly
pnpm dlx @neontechspace/fluxerly init --template ts --dir my-bot
# Templates: js | ts | effect. Options: --dir <folder>, --pm npm|pnpm|bun, --no-install
```

Verify an existing bot project offline (Node.js version, ESM, `tsconfig.json`, TypeScript 7, `@types/node`, Effect peer, installed `node_modules` drift, `AGENTS.md`, `.gitignore` and `.env` token checks without printing secrets):

```sh
pnpm exec fluxerly doctor
pnpm exec fluxerly doctor --dir my-bot --json
```

Start an agent-assisted triage session or print a redacted triage brief with Fluxerly's triage playbook to separate bot setup, Fluxer behavior and SDK bugs:

```sh
pnpm exec fluxerly triage
pnpm exec fluxerly triage --print
# Options: [problem], --agent antigravity|claude|codex|opencode|t3code|other, --model <id>, --dir <folder>, --log <file>, --run <command>, --print
```

Add, refresh, check or print project agent instructions (`AGENTS.md`, `.agents/skills/fluxerly/SKILL.md`, `.cursor/rules/fluxerly.mdc`, `CLAUDE.md` or `GEMINI.md`):

```sh
pnpm exec fluxerly agents --target agents
pnpm exec fluxerly agents --target all
pnpm exec fluxerly agents --check
pnpm exec fluxerly agents --print
# Targets: agents | skill | cursor | claude | gemini | all
```

Generate a Fluxer bot installation URL offline:

```sh
pnpm exec fluxerly invite <applicationId> --permissions ViewChannel,SendMessages,ReadMessageHistory
# Options: --permissions <value>, --instance <url>. Pass --help to any subcommand for focused usage
```

Keep `FLUXER_BOT_TOKEN` in `.env` (never in code, logs or commits) and start with `node --env-file-if-exists=.env bot.ts` (or `bot.js`)

## Non-negotiable SDK rules

1. Import only from `@neontechspace/fluxerly`, `@neontechspace/fluxerly/effect`, `@neontechspace/fluxerly/testing` or `@neontechspace/fluxerly/effect/testing`, never from `dist` or `src`
2. Use `defineBot` and `runBot` for bots, starting only under `if (import.meta.main)` so tests can import `bot` without a token or network. Use `createClient({ token })` only for manual lifecycle control
3. In the default API, every network call returns `ResultAsync`. Always `await` and check `result.isErr()`, unwrap with `await orThrow(...)`, or return the `ResultAsync` from a handler so the SDK reports expected failures
4. Read the bot token from `process.env.FLUXER_BOT_TOKEN` and never hardcode or log it
5. Use only methods declared in `node_modules/@neontechspace/fluxerly/dist/api/default/*.d.ts` (or `dist/api/effect/*.d.ts`)
6. Test every bot behavior with `createTestBot` from `@neontechspace/fluxerly/testing` (or `@neontechspace/fluxerly/effect/testing`) before running live

## Patterns that do not exist in Fluxerly

- No `new Client()` or `client.login(token)`: Use `runBot({ token, ...bot })`, or `createClient({ token })` followed by `client.run()`
- No intents: Fluxer delivers events by permissions, visibility and subscriptions (member presence updates use `client.presence.setMembers`)
- No slash commands or interactions: Commands are prefix commands under `runBot({ commands: { prefix, commands } })`
- Messages and channels are read-only data without methods: No `message.reply()`, `message.delete()` or `channel.send()`. Use handler `{ reply }` or `client.messages.send(channelId, content)`
- Event handlers in `runBot` receive a context object `{ message, reply, client, signal }`, not a bare message
- Bot authors use `message.author.isBot`, not `message.author.bot` (`runBot` already skips bot messages unless `ignoreBots: false`)
- Communities are named guilds in SDK identifiers such as `guildId`
- Voice signaling works cleanly today through `client.voice` (`join`, `leave`, `updateState`) plus typed `voiceStateUpdate`, `voiceServerUpdate`, `voiceSignal` and opcode 12 `gatewayError` refusal events while keeping `gateway.ignoredEvents: "auto"` active. Built-in audio transport and playback are planned for Fluxer's own voice engine so bots avoid lock-in to a temporary media layer, and bots needing audio today can pass the typed `voiceServerUpdate` grant straight to their own media client (member voice controls, voice notes and audio or video attachments also work)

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

- Guards and stages: `guards.guildOnly()`, `guards.dmOnly()`, `guards.ownerOnly()`, `guards.ownerOnly(ids)`, `guards.guildOwnerOnly()`, `guards.requirePermissions(names)`, `guards.requireBotPermissions(names)`, `guards.requireRoles(roleIds, options?)` and post-parse `guards.canManage(argumentName, options?)` under `afterParse`. Built-in community guards narrow `context.message.guildId` to `string` across `afterParse`, `cooldown.key` and `execute`
- Arguments and help: Argument schemas support `default` on `text`, `boolean`, `choice` and `custom`, `minLength`/`maxLength` on `text`, and `caseInsensitive` on `choice`. Cooldowns are `{ durationMs, per: "user" | "channel" | "guild" }`. Marking `hidden: true` hides a command from help without blocking execution. Command context provides `help()` (including focused `help({ command })`), `sendHelp()`, `confirm(prompt, options?)`, `paginate(pages)`, `client` and `signal`
- Lifecycle and multi-event queues: `runBot` skips bot messages (`ignoreBots: false` disables), stops cleanly on SIGINT and SIGTERM (`processSignals: false` disables), logs fatal startup failures once and sets exit code 1. Use `client.onMany(events, handler, { partition })` for one shared per-key ordered queue across multiple event types (including typed `threadMemberUpdate`), and release `ScheduledTask` handles with `using` (`Symbol.dispose`) or `close()`
- Builders, helpers, collectors and lookups: Pass ready `MessageBuilder` instances (with `.tts()`, `.nonce()`, `.suppressEmbeds()`, `.suppressNotifications()`, dynamic `addEmbeds`) directly to sends and replies, and use `EmbedBuilder.from`, `.clone()` and string shorthands `.image(url)`, `.thumbnail(url)` and `.footer(text)`. Helpers include `permissionBits.overwrite({ id, type, allow?, deny? })`, `format`, `links`, `snowflakes`, `display`, `assets`, `text` and `colors` (keep IDs as decimal strings). Download or stream attachments with `client.attachments.download(attachment, { maxBytes })` or `client.attachments.stream(attachment, { maxBytes })`, wait for replies, reactions or confirmations with `client.messages.collect`, `client.messages.collectReactions` (supports emoji arrays and opt-in `includeRemovals`) and `client.messages.confirm`, check hierarchy with `client.roles.fetchCanManage` and `client.members.fetchCanManage` (both accepting `preferCache`), inspect gateway/public app metadata with `client.gateway.fetchBot` and `client.application.fetchPublic`, and run OAuth2 flows with `oauth.createState()` and `oauthClient.request(accessToken, input)`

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

- Controls: `ready()`, `say()`, `emit()`, `fixtures`, `rest.respond()`, `requests()`, `commands()`, `logs()`, `counters()`, `failures()`, `idle()`, `disconnect()` and `clock: "manual"` with `advance(ms)`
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
            _: (error) => console.error(describeError(error)),
        })
        return
    }

    const bytes = await orThrow(client.attachments.download(attachment, { maxBytes: 1_048_576 }))
    return { messageId: sent.value.id, byteLength: bytes.byteLength }
}
```

- Inspect failures with `errors.apiCode(error)`, `errors.isNotFound(error, resource?)` (including `"ban"` for `UNKNOWN_BAN`, noting Fluxer also returns HTTP 404 `UNKNOWN_CHANNEL` for channels hidden from the bot, and both `apiCode` and `isNotFound` unwrap Effect `Cause` values), `errors.isRetryable(error)`, `errors.retryAfterMs(error)`, `errors.outcome(error)` and `errors.match(error, handlers)` (returns a non-undefined value when `_` is provided)
- Check `errors.outcome(error)` (`"notDispatched"`, `"rejected"`, `"unknown"` or `undefined`): Never repeat a write whose outcome is `"unknown"` or `undefined` without reconciling Fluxer's current state first, because the change may already have applied
- Print any failure with `describeError(error)` and read `error.hint`, `error.inputValidation` (`path`, `constraint`, `explanation`), `error.apiError` (`code`, `providerCode`, `validationErrors`), `error.details.requiredPermissions` and `error.details.streamUsed` (needs a fresh stream or bytes)
- Wait `errors.retryAfterMs(error)` milliseconds before retrying when it returns a number, and create a new client after a failed `client.run()` because `run()` permanently closes its client
- Return a `Result` from handlers or unwrap with `await orThrow(client.messages.send(...))` and handle failures centrally via `runBot({ onError })`. Invalid local options throw `ConfigurationError` synchronously
- Debug live runs with `FLUXERLY_DEBUG=rest,gateway`, run `pnpm exec fluxerly doctor --json` for static offline setup checks, or run `pnpm exec fluxerly triage --print` for a redacted SDK and bot triage brief
- For Fluxer REST endpoints without a dedicated namespace method, use `client.rest.call("METHOD /path/{param}", { params, query, body })` (typed Fluxer names) or `client.rest.request` (untyped)
- For raw gateway dispatches, listen to `client.on("raw", (dispatch) => ...)` and check `dispatch.documented` before narrowing on `dispatch.t`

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
- [JS/TS client methods by task](https://fluxerly.neontechspace.com/docs/api/tasks-js.md)
- [Effect client methods by task](https://fluxerly.neontechspace.com/docs/api/tasks-effect.md)
- [Every client method by task](https://fluxerly.neontechspace.com/docs/api/tasks.md)
- [Condensed API reference](https://fluxerly.neontechspace.com/docs/llms-reference.txt)
- [Docs index](https://fluxerly.neontechspace.com/docs/llms.txt) and [all guides](https://fluxerly.neontechspace.com/docs/llms-full.txt)
