# Fluxerly.js

Fluxerly.js (FluxerlyJS) is a Fluxer-native bot SDK for JavaScript, TypeScript and Effect on Node.js 26.13 or newer (ESM only, TypeScript 7 for type checking)

[Home](https://fluxerly.neontechspace.com/) ·
[Playground](https://fluxerly.neontechspace.com/playground/) ·
[Docs](https://fluxerly.neontechspace.com/docs/) ·
[Quick start](https://fluxerly.neontechspace.com/docs/quick-start/) ·
[API reference](https://fluxerly.neontechspace.com/docs/api/) ·
[Changelog](https://fluxerly.neontechspace.com/docs/changelog/) ·
[Examples](https://fluxerly.neontechspace.com/docs/examples/) ·
[FAQ](https://fluxerly.neontechspace.com/docs/faq/) ·
[Agent skill](https://fluxerly.neontechspace.com/SKILL.md) ·
[llms.txt](https://fluxerly.neontechspace.com/llms.txt) ·
[NeonFlux, a bot built with it](https://github.com/NeonTechSpace/NeonFlux)

Fluxerly.js handles HTTP requests and gateway connections for messages, events, community resources and commands. Both APIs use the same underlying code

| API                       | Import                                   | Application style                                                                              |
| ------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------- |
| JavaScript and TypeScript | `@neontechspace/fluxerly`                | Async/await with a Result that reports success or failure                                      |
| Effect                    | `@neontechspace/fluxerly/effect`         | Effect programs with typed failures, scopes and interruption                                   |
| Testing                   | `@neontechspace/fluxerly/testing`        | Offline tests with a stateful `TestWorld`, `fixtures.decoded` and in-memory transport          |
| Effect testing            | `@neontechspace/fluxerly/effect/testing` | The same test client and `TestWorld` for Effect programs                                       |
| Universal core            | `@neontechspace/fluxerly/core`           | Zero-dependency constants, permissions, pure helpers, builders, Markdown AST, cards and PKCE   |
| Edge client               | `@neontechspace/fluxerly/edge`           | Web-standard Fetch REST, OAuth, webhook and discovery client with zero Node built-ins          |
| Permission preflight      | `@neontechspace/fluxerly/preflight`      | Declarative capability manifests, least-privilege invite URLs and guild permission audits      |
| Reaction panels           | `@neontechspace/fluxerly/panels`         | Idempotent reaction sync, edit-or-replace panels, action bars, radios and echo suppression     |
| Bulk operations           | `@neontechspace/fluxerly/bulk`           | Budget-bounded member and channel batches plus self-lockout-safe channel permission overwrites |
| Health probes             | `@neontechspace/fluxerly/health`         | Liveness and readiness evaluation plus a loopback HTTP health probe server                     |
| OpenTelemetry and metrics | `@neontechspace/fluxerly/otel`           | Zero-dependency metrics aggregation, Prometheus text exposition and OpenTelemetry Meter bridge |

The default API does not require learning or setting up Effect. Applications that use Effect directly must install a version within the Effect range described below

## What Fluxerly includes

Fluxerly is built for developers at every skill level, from a first bot in one file to large multi-host production bots that need full control

- **One-file start and 6 examples:** Scaffold JavaScript, TypeScript or Effect bots with tests via `fluxerly init`, paired with `runBot` graceful Ctrl+C draining, `teardown` cleanup and clear startup fixes
- **Structured, actionable errors:** Network calls return typed Results with stable codes, suggested fixes, typo hints and automatic token masking, backed by the interactive [error and log code matcher](https://fluxerly.neontechspace.com/docs/codes/)
- **Commands, guards and collectors:** Typed prefix commands with guard combinators, shared command-group guards and cooldowns, middleware and generated help, alongside `EmbedBuilder`, `MessageBuilder` and collectors
- **Complete Fluxer coverage:** Messages, embeds, auto-refreshing attachments, voice notes, reactions, threads, forums, search past page 400, webhooks, OAuth2 and self-hosted Fluxer instances
- **Stage channels and voice signaling:** Manage live stages with `client.stages` and handle engine-agnostic voice joins, refusals, voice-state caching, voice regions and speaker controls with `client.voice`
- **Typed raw escape hatches:** Reach any bot or OAuth2 route with compile-time field checking via `client.rest.call` and `OAuthClient.call`, call newer endpoints with `rest.request` and read typed raw gateway events
- **Zero-bloat subpath exports:** Import `@neontechspace/fluxerly/core` or `@neontechspace/fluxerly/edge` in Cloudflare Workers, Convex, Deno, Bun or browsers with zero Node built-ins, WebSockets, Effect or `neverthrow`, and opt into `/preflight`, `/panels`, `/bulk`, `/health` or `/otel` only where needed
- **Zero-network testing and local dev playground:** Test offline through `/testing` and `/effect/testing` with a stateful `TestWorld`, `fixtures.decoded`, `createTestBot`, personas and a virtual clock, rehearse bots in `fluxerly simulate` with `:clock`, `:reload` and `:export` to `node:test`, or launch the local hot-reload visual playground with `fluxerly dev`
- **Zero-backend browser Playground:** Try real `@neontechspace/fluxerly` JavaScript, TypeScript and Effect 4 bots live across 7 presets with fault injection, wire inspection and instant ZIP starter downloads at [fluxerly.neontechspace.com/playground/](https://fluxerly.neontechspace.com/playground/)
- **Two APIs, one engine:** Write async/await with Results in `@neontechspace/fluxerly` or native Effect 4 in `@neontechspace/fluxerly/effect`, backed by one shared runtime
- **Multi-host production scale:** Automatic sharding, `zstd-stream` gateway compression, HTTP REST rate-limit coordination, `minimal`/`balanced`/`full` cache profiles, privacy-safe L2 cache snapshot `kinds` with conflict fencing, singleflight reads, process supervision with rolling restarts, health probes and metrics hooks
- **Built-in 9-command CLI and AI-ready docs:** Shipped TypeScript `src/` and source maps, 9 built-in CLI commands (`init`, `doctor`, `verify`, `simulate`, `dev`, `codes`, `triage`, `agents`, `invite`), plus [SKILL.md](https://fluxerly.neontechspace.com/SKILL.md), [llms.txt](https://fluxerly.neontechspace.com/llms.txt), [codes.md](https://fluxerly.neontechspace.com/docs/codes.md) and [endpoints.md](https://fluxerly.neontechspace.com/docs/api/endpoints.md)
- **Tracked against Fluxer's server:** Automated drift checks across Fluxer's API documents and server source, verified by offline contract tests, live Fluxer checks and multi-model reviews

The result is less infrastructure to build, with testing, simulation, diagnostics and multi-host production structure already in place

## Stage channels and voice

Stage channels (`ChannelType.Stage`) and engine-agnostic voice signaling work today for both community channels and private calls (`guildId: null`). Manage live stages and speaker requests with `client.stages` and stage gateway events, and handle voice joins, `VoiceServerUpdate` grants, opcode 12 refusals, voice regions, opt-in voice-state caching and guild voice-state REST through `client.voice` without turning off `gateway.ignoredEvents: "auto"`. Member voice controls (move, mute, deafen, disconnect and atomic `members.edit`), voice notes and audio or video attachments also work out of the box

Fluxerly covers voice signaling, states, caches and stage APIs only, with no LiveKit audio transport. Built-in audio and video transport waits for Fluxer's own native voice engine so bots avoid lock-in to a temporary media layer. Applications that need live media today can pass the typed `VoiceServerUpdate` credentials directly to their own media client

## Install

Fluxer moves fast, and Fluxerly keeps pace. Two channels fit different bots:

- **Stable:** Releases that passed every check, for bots that value calm
- **Nightly:** The newest changes as they land, for bots that want them first

Building and running a bot requires Node.js 26.13.0 or newer (`>=26.13.0`). Repository CI also tests newer Node.js LTS releases without raising that minimum unless Fluxerly requires a newer Node.js feature. JavaScript needs no compiler. Use TypeScript 7 to check types or compile TypeScript code, with `@types/node` as a development dependency

Install the Stable channel with npm, pnpm or Bun:

```sh
npm install @neontechspace/fluxerly
pnpm add @neontechspace/fluxerly
bun add @neontechspace/fluxerly
```

Nightly releases can include breaking changes, so pin the exact version. A fresh install without a lockfile then cannot pick up a newer nightly that breaks the API:

```sh
npm install --save-exact @neontechspace/fluxerly@nightly
pnpm add --save-exact @neontechspace/fluxerly@nightly
bun add --exact @neontechspace/fluxerly@nightly
```

Keep the package manager's lockfile for reproducible installs and review the changelog before upgrading. The installed package also contains the changelog as `CHANGELOG.md`

## Start a bot

This bot replies **Pong!** to **!ping**. A bot needs a Fluxer application, its bot token and an invite to a community. [Create a bot](https://fluxerly.neontechspace.com/docs/create-a-bot/) walks through these steps and the permissions the bot needs

Generate a starter project with a working test using `npx @neontechspace/fluxerly init`, `pnpm dlx @neontechspace/fluxerly init` or `bunx @neontechspace/fluxerly init`. Choose JavaScript, TypeScript or Effect from the prompt, or follow the [quick start](https://fluxerly.neontechspace.com/docs/quick-start/) to set up the same project by hand

Pass `[dir]` or `--dir <folder>` to target a directory, `--template js|ts|effect` to skip the language prompt, `--example starter|small-bot|moderation|reaction-roles|tickets|welcome` to scaffold a full example, `--pm npm|pnpm|bun` to pick the package manager or `--no-install` to skip installation. Existing `.env` files stay untouched, and missing `node_modules` and `.env` lines are appended to `.gitignore`

This is the generated `bot.js`:

```js
import { defineBot, runBot } from "@neontechspace/fluxerly"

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

// Running this file starts the bot, while importing it from a test does not.
// A failure that stops the bot, such as a rejected token, is logged and sets a failing exit code
if (import.meta.main) await runBot({ token: process.env.FLUXER_BOT_TOKEN, ...bot })
```

The same code works in JavaScript and TypeScript. The file exports the bot's options as `bot`, so the generated test can import them and run the bot without a token or a network. The `defineBot` function returns them unchanged and keeps the types of command arguments. Set `FLUXER_BOT_TOKEN` in `.env`, check the bot with `npm test` and start it with `npm start`, then send **!ping** in a channel where the bot can read and reply. While changing the bot, `npm run dev` restarts it after each saved change

By default, messages from bots, including the bot's own replies, skip the commands. Press Ctrl+C to stop the bot and wait for SDK cleanup. A permanent connection failure stops the bot, prints what went wrong with a suggested fix and reports failure to the operating system. The bot must still stop or finish work it starts outside the SDK, such as database writes

While it runs, the bot prints startup, readiness, lost connections, long rate-limit waits, shutdown and any handler error in full. Set `FLUXERLY_DEBUG=1` to add Debug records, or pass `logging` settings to change levels or send records to another logger. Records never contain the token. The SDK is ESM-only, so `require()` fails with an explanation instead of loading it

The same configuration object accepts `events` for event handlers, `setup` for startup work and `teardown` for cleanup once `client.shutdown({ drainMs })` finishes. For direct control over connection and shutdown, use `createClient`. Both are available in JavaScript and TypeScript without using Effect

## Start an Effect bot

The Effect API provides the same one-object `runBot` configuration alongside `FluxerClient.layer` and `FluxerClient.layerConfig` (with `shutdownDrainMs` for draining scope teardown) and Effect-native `EffectSessionStore` and `EffectIdentifyCoordinator` sharding hooks. Handlers return Effects instead of Promises and Results, using the application's Effect runtime and services while waiting for cleanup before finishing. The file `examples/starter/bot-effect.ts` shows the complete bot

Before running the Effect example, add Effect 4 to the bot project's dependencies with `npm install effect@4`, `pnpm add effect@4` or `bun add effect@4`. The SDK accepts the Effect range listed under `peerDependencies.effect` in `node_modules/@neontechspace/fluxerly/package.json`. Later Effect 4 releases are accepted. Effect 3 and Effect 4 prereleases are not

Run `npm ls effect`, `pnpm list effect` or `bun why effect` in the bot project to inspect the installed version. Recheck the SDK manifest when upgrading the SDK

## Built-in CLI and coding agents

Coding agent tools do not read instructions inside installed dependencies automatically. After installing the SDK in a bot project, run `npx --no fluxerly agents`, `pnpm exec fluxerly agents` or `bunx --no-install fluxerly agents` to write Fluxerly's rules into `AGENTS.md`

Pass `--target skill`, `--target cursor`, `--target claude`, `--target gemini`, `--target copilot` or `--target all` for tool-specific instruction files. Use `--dir <folder>` for a subdirectory, `--check` to verify freshness in CI or `--print` to read the rules without writing files

All nine CLI subcommands ship inside the package:

- **Init** (`fluxerly init [dir]`): Scaffolds JavaScript, TypeScript or Effect starters and 6 bundled examples (`--template`, `--example`, `--dir`, `--pm`, `--no-install`)
- **Doctor** (`fluxerly doctor`): Runs offline static checks (`--dir`, `--strict`, `--json`) covering Node.js, ESM, `tsconfig.json`, TypeScript 7, `@types/node`, Effect, local or monorepo-hoisted `node_modules` drift, source imports, `AGENTS.md`, `.gitignore` and `.env` hygiene
- **Verify** (`fluxerly verify`): Runs one opt-in read-only credential and shard check (`GET /users/@me` and `GET /gateway/bot`, `--dir`, `--instance`, `--timeout`, `--json`) without retrying HTTP 429
- **Simulate** (`fluxerly simulate [entry]`): Boots a bot offline in an interactive `TestWorld` REPL with `:clock` time control, `:reload` hot reloading and `:export` to `node:test` (`--dir`, `--mode`, `--persona`, `--script`, `--export`, `--debug`)
- **Dev** (`fluxerly dev [entry]`): Starts a zero-dependency local hot-reload visual playground and REST cost profiler on `127.0.0.1` (`--dir`, `--port`, `--mode`, `--persona`, `--debug`, `--no-open`)
- **Codes** (`fluxerly codes [query]`): Looks up SDK error codes, operation reasons and log codes offline (`--kind`, `--json`)
- **Triage** (`fluxerly triage [problem]`): Bundles redacted context, doctor checks, detected SDK codes and optional `--log` or `--run` debug traces for Antigravity, Claude Code, Codex, OpenCode, T3 Code or any other agent
- **Agents** (`fluxerly agents`): Syncs or checks Fluxerly rules across `AGENTS.md`, skills and IDE rule files (`--target`, `--dir`, `--check`, `--print`)
- **Invite** (`fluxerly invite <applicationId>`): Builds offline Fluxer bot installation URLs from permission names, a bitfield or least-privilege bot inspection (`--permissions`, `--from`, `--instance`)

The complete agent guide is `agents/AGENTS.md` inside the installed package. Agents that read web pages can start from the compact [SKILL.md](https://fluxerly.neontechspace.com/SKILL.md), the docs' [llms.txt](https://fluxerly.neontechspace.com/llms.txt), or the machine-readable [codes.md](https://fluxerly.neontechspace.com/docs/codes.md) and [endpoints.md](https://fluxerly.neontechspace.com/docs/api/endpoints.md) references

The installed `package.json` lists the supported Node.js version and import paths. The files listed in the `types` entries inside `exports` contain the API reference and examples

## Issues and security

Report bugs and request features in [GitHub issues](https://github.com/NeonTechSpace/Fluxerly.js/issues). Report vulnerabilities privately as the [security policy](https://github.com/NeonTechSpace/Fluxerly.js/security/policy) describes, never in a public issue
