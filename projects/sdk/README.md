# Fluxerly.js

Fluxerly.js (FluxerlyJS) is a Fluxer bot SDK for JavaScript, TypeScript and Effect on Node.js. Build commands, handle events and test a bot in a simulated community before connecting to Fluxer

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

## Try a Fluxer ticket bot without a token

Open the ticket bot in [TypeScript](https://fluxerly.neontechspace.com/playground/#tickets), [JavaScript](https://fluxerly.neontechspace.com/playground/#tickets-js) or [Effect](https://fluxerly.neontechspace.com/playground/#tickets-effect). Select **Run** and send `!ticket` as **Member**. Open **World** to see who can read the new channel. Switch to **Other Member** in **Chat** to check that the channel is inaccessible

Use **Download Starter** for the project and example tests. Open **Share** to replay the session or choose **Download Tests** (under **More** on small screens) to keep the steps just tried. Check the expected replies and [ticket permissions](https://fluxerly.neontechspace.com/docs/examples/#support-tickets) before using the recording as a regression test

## Test locally with Node.js

Use the latest Node.js 26 LTS patch for new bots. Node.js 22 from 22.22.2, 24 from 24.15.0 and 26 from 26.13.0 are supported through [end of life](https://fluxerly.neontechspace.com/docs/support-and-compatibility/).
The commands below use the SDK version described here. Check the [changelog](https://fluxerly.neontechspace.com/docs/changelog/) when using a different version

```sh
npx @neontechspace/fluxerly init support-bot --template ts --example tickets
cd support-bot
npx --no fluxerly audit --json
npm test
npm run playground
```

The [offline audit](https://fluxerly.neontechspace.com/docs/cli/#check-a-project-with-audit) checks setup and estimates invite permissions across local imports. A coding agent can use the generated `AGENTS.md` and the JSON report to fix a missing permission, then run the tests to check the bot's behavior

The local Playground reloads on save. Switch channels, simulate a member joining, inject a failed request or inspect repeated reads. Use `npm run simulate` for the same bot in a terminal

## Choose an API

Both APIs share the same gateway and HTTP client. Projects use ES modules and TypeScript 7 for type checking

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

- **One-file start and 6 examples:** Scaffold JavaScript, TypeScript or Effect bots with tests via `fluxerly init`, paired with `runBot` graceful Ctrl+C draining, `teardown` cleanup and clear startup fixes
- **Structured, actionable errors:** Network calls return typed Results with stable codes, suggested fixes, typo hints and automatic token masking, backed by the interactive [error and log code matcher](https://fluxerly.neontechspace.com/docs/codes/)
- **Commands, guards and collectors:** Typed prefix commands with guard combinators, shared command-group guards and cooldowns, middleware and generated help, alongside `EmbedBuilder`, `MessageBuilder` and collectors
- **Complete Fluxer coverage:** Messages, embeds, auto-refreshing attachments, voice notes, reactions, threads, forums, search past page 400, webhooks, OAuth2 and self-hosted Fluxer instances
- **Stage channels and voice signaling:** Manage live stages with `client.stages` and handle engine-agnostic voice joins, refusals, voice-state caching, voice regions and speaker controls with `client.voice`
- **Typed raw escape hatches:** Reach any bot or OAuth2 route with compile-time field checking via `client.rest.call` and `OAuthClient.call`, call newer endpoints with `rest.request` and read typed raw gateway events
- **Zero-bloat subpath exports:** Import `@neontechspace/fluxerly/core` or `@neontechspace/fluxerly/edge` in Cloudflare Workers, Convex, Deno, Bun or browsers with zero Node built-ins, WebSockets, Effect or `neverthrow`, and opt into `/preflight`, `/panels`, `/bulk`, `/health` or `/otel` only where needed
- **[Confirmed replies](https://fluxerly.neontechspace.com/docs/testing/#inspect-what-the-bot-sent)** in `say`, `react` and `turn` count a successful retry once. Rejected and uncertain sends stay in `requests()` for inspection
- **[Permission tests](https://fluxerly.neontechspace.com/docs/testing/#seed-a-stateful-community-with-createtestworld)** start with a non-administrator bot. Check access with `world.permissionsFor`, advance time to test expiring timeouts and capture changes with `recordedEffects`
- **[Complete example bots](https://fluxerly.neontechspace.com/docs/examples/)** cover tickets, welcome messages, moderation and reaction roles. Try [a greeting with a cooldown](https://fluxerly.neontechspace.com/playground/#small-bot) for a smaller starting point
- **Two APIs, one engine:** Write async/await with Results in `@neontechspace/fluxerly` or native Effect 4 in `@neontechspace/fluxerly/effect`, backed by one shared runtime
- **Multi-host production scale:** Automatic sharding, `zstd-stream` gateway compression, HTTP REST rate-limit coordination, `minimal`/`balanced`/`full` cache profiles, privacy-safe L2 cache snapshot `kinds` with conflict fencing, singleflight reads, process supervision with rolling restarts, health probes and metrics hooks
- **Built-in CLI and AI-ready docs:** Shipped TypeScript `src/` and source maps, [CLI tools for testing, permissions and troubleshooting](https://fluxerly.neontechspace.com/docs/cli/), plus [SKILL.md](https://fluxerly.neontechspace.com/SKILL.md), [llms.txt](https://fluxerly.neontechspace.com/llms.txt), [codes.md](https://fluxerly.neontechspace.com/docs/codes.md) and [endpoints.md](https://fluxerly.neontechspace.com/docs/api/endpoints.md)
- **Tracked against Fluxer's server:** Automated drift checks across Fluxer's API documents and server source, verified by offline contract tests, live Fluxer checks and multi-model reviews

## Stage channels and voice

Stage channels (`ChannelType.Stage`) and engine-agnostic voice signaling work today for both community channels and private calls (`guildId: null`). Manage live stages and speaker requests with `client.stages` and stage gateway events, and handle voice joins, `VoiceServerUpdate` grants, opcode 12 refusals, voice regions, opt-in voice-state caching and guild voice-state REST through `client.voice` without turning off `gateway.ignoredEvents: "auto"`. Member voice controls (move, mute, deafen, disconnect and atomic `members.edit`), voice notes and audio or video attachments also work out of the box

Fluxerly covers voice signaling, states, caches and stage APIs only, with no LiveKit audio transport. Applications that need live media can pass the typed `VoiceServerUpdate` credentials directly to their own media client. Fluxer is moving channels to its own voice system, whose servers need a client that speaks QUIC and DAVE version 2. A bot with such a client joins there with `fluxerVoice: true`

## Install

Fluxer moves fast, and Fluxerly keeps pace. Two channels fit different bots:

- **Stable:** Releases that passed every check, for bots that value calm
- **Nightly:** The newest changes as they land, for bots that want them first

Check the installed SDK's `engines.node` range when using an older release. JavaScript needs no compiler. Use TypeScript 7 to check types or compile TypeScript code, with `@types/node` as a development dependency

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

Open [Commands in the Playground](https://fluxerly.neontechspace.com/playground/#commands), select **Run** and send **!ping**. The bot replies **Pong!** without a token or installation

Generate a starter project with a working test using `npx @neontechspace/fluxerly init`, `pnpm dlx @neontechspace/fluxerly init` or `bunx @neontechspace/fluxerly init`. Choose JavaScript, TypeScript or Effect from the prompt, or follow the [quick start](https://fluxerly.neontechspace.com/docs/quick-start/) to set up the same project by hand

Pass `[dir]` or `--dir <folder>` to target a directory, `--template js|ts|effect` to skip the language prompt, `--example starter|small-bot|moderation|reaction-roles|tickets|welcome` to scaffold a full example, `--pm npm|pnpm|bun` to pick the package manager or `--no-install` to skip installation. Existing `.env` files stay untouched, and missing `node_modules` and `.env` lines are appended to `.gitignore`

This is the generated `bot.js`:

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

The same code works in JavaScript and TypeScript. Tests import `bot` and use the `simulateWorld` permissions to run without a token. The `defineBot` function returns the options unchanged and keeps command argument types

In the generated project, run `npm run simulate`. Try `!ping`, then `:fault 403` and `!ping` again. The second send shows one attempt and zero confirmed replies. Use `:export session.test.ts` to save a test that replays the fault

[Create a bot](https://fluxerly.neontechspace.com/docs/create-a-bot/) to connect to Fluxer. Set `FLUXER_BOT_TOKEN` in `.env`, run `npx --no fluxerly doctor --launch` and start the bot with `npm start`. The `npm run dev` script also connects to Fluxer and restarts the live bot after each save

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

The [CLI guide](https://fluxerly.neontechspace.com/docs/cli/) covers the bundled commands

- **Init** (`fluxerly init [dir]`): Scaffolds JavaScript, TypeScript or Effect starters and 6 bundled examples (`--template`, `--example`, `--dir`, `--pm`, `--no-install`)
- **Doctor** (`fluxerly doctor`) checks the project locally and names only what needs a person, each with its fix. Use `--offline --strict` without a token or `--launch` before connecting. Compare with an earlier report through `--compare` or check a list of folders with `--projects`
- **Audit** (`fluxerly audit [entry]`) combines strict offline setup checks and permission inspection. Add `--json` for scripts. Only `--script <file>` runs the bot, so use that option with trusted projects
- **Verify** (`fluxerly verify`): Runs one opt-in read-only credential and shard check (`GET /users/@me` and `GET /gateway/bot`, `--dir`, `--instance`, `--timeout`, `--json`) without retrying HTTP 429
- **Simulate** (`fluxerly simulate [entry]`) switches personas and channels in a test world and says why a message got no answer. Use `:expect reply "Pong!"` to check a reply in a script, `:export` to save a regression test or `--script <file> --strict --json` to check a session in CI
- **Dev** (`fluxerly dev [entry]`): Starts a zero-dependency local hot-reload visual playground and REST cost profiler on `127.0.0.1` (`--dir`, `--port`, `--mode`, `--persona`, `--debug`, `--no-open`)
- **Codes** (`fluxerly codes [query]`): Looks up SDK error codes, operation reasons and log codes offline (`--kind`, `--json`)
- **Triage** (`fluxerly triage [problem]`): Explains the last crash with `--log-only`, from the file a crashed bot leaves in `.fluxerly/crashes`, and turns a supervisor log into a timeline with `--log night.log --log-only`, both without an agent. For a coding agent, it bundles redacted context, doctor checks, detected SDK codes and optional `--log` or `--run` debug traces for Antigravity, Claude Code, Codex, OpenCode, T3 Code or any other agent. An agent starts only when a person picks one or passes `--agent`
- **Agents** (`fluxerly agents`): Syncs or checks Fluxerly rules across `AGENTS.md`, skills and IDE rule files (`--target`, `--dir`, `--check`, `--print`)
- **Invite** (`fluxerly invite [applicationId]`) checks estimated permissions offline with `--from bot.ts --check`. Supply the public application ID to build an invite URL

The complete agent guide is `agents/AGENTS.md` inside the installed package. Agents that read web pages can start from the compact [SKILL.md](https://fluxerly.neontechspace.com/SKILL.md), the docs' [llms.txt](https://fluxerly.neontechspace.com/llms.txt), or the machine-readable [codes.md](https://fluxerly.neontechspace.com/docs/codes.md) and [endpoints.md](https://fluxerly.neontechspace.com/docs/api/endpoints.md) references

The installed `package.json` lists the supported Node.js version and import paths. The files listed in the `types` entries inside `exports` contain the API reference and examples

## Issues and security

Report bugs and request features in [GitHub issues](https://github.com/NeonTechSpace/Fluxerly.js/issues). Report vulnerabilities privately as the [security policy](https://github.com/NeonTechSpace/Fluxerly.js/security/policy) describes, never in a public issue
