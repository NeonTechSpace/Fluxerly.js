---
title: "Build a Fluxer bot"
navTitle: "Overview"
description: "Start a Fluxer bot, explore SDK architecture and read the API reference for JavaScript, TypeScript and Effect"
---

Fluxerly.js is a Fluxer-native ESM SDK for Node.js 26.13 or newer. Follow these steps to go from an empty folder to a tested, running bot:

1. [Create a bot](/docs/create-a-bot/): Register a Fluxer application, copy its bot token and generate an invite URL with the required permissions
2. [Quick start](/docs/quick-start/): Scaffold a starter project, store the token in `.env` and test `!ping` locally or against Fluxer
3. [Use the Fluxerly CLI](/docs/cli/): Scaffold examples with `fluxerly init`, verify setup offline with `fluxerly doctor`, simulate bots locally with `fluxerly simulate` and inspect failures with `fluxerly triage`
4. [Open the Playground](/playground/): Run and edit Fluxer bots directly in the browser against an in-memory community with no token required, or browse complete [example bots](/docs/examples/) and the [small bot walkthrough](/docs/small-bot/)

## How the SDK is structured

Every bot shares one gateway, REST queue, rate-limit handler, caching layer and diagnostics pipeline across two execution APIs and matching zero-network test harnesses:

- **Default JavaScript and TypeScript API:** Imported from `@neontechspace/fluxerly`, using `async` functions and explicit [`Result`](/docs/glossary/#result) values for expected Fluxer or network failures instead of uncaught exceptions. Call `orThrow` when throwing fits better, or return a result from a handler so the SDK reports it automatically
- **Optional native Effect 4 API:** Imported from `@neontechspace/fluxerly/effect`, exposing the same client, commands, collectors and supervision with typed error channels, scoped resource cleanup and `Layer` composition
- **Built-in prefix command router:** Registers commands, groups, typed arguments, permission guards, cooldowns and generated help pages inside `runBot` or standalone routers
- **In-memory test harness:** Runs real decoders, caches, commands and handlers against an in-memory Fluxer gateway and HTTP transport with `createTestBot`, `createTestClient` and `createTestWorld`, without a token or live network
- **Production supervision and CLI:** Adds automatic sharding, session resume, graceful shutdown draining, multi-process supervision and the bundled `fluxerly` CLI for scaffolding, offline setup checks, simulation and triage

## Install and run a first bot

Install the package in an ESM project with `"type": "module"` in `package.json`:

{{installation}}

Start a bot that answers `!ping` in one file. The `runBot` function registers commands before connecting, skips bot-authored messages, reconnects automatically, drains active work on Ctrl+C or SIGTERM and logs failures with suggested fixes:

```ts playground
import { runBot } from "@neontechspace/fluxerly"

await runBot({
    token: process.env.FLUXER_BOT_TOKEN,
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
```

## Build commands, messages and events

Learn the SDK's mental model before expanding a bot into modules and community workflows:

- [Core concepts](/docs/core-concepts/): Clients, gateway versus REST, explicit Results, opt-in caches and shutdown ownership
- [Patterns that work differently](/docs/different-patterns/): Fluxerly's design choices, including `runBot`, no gateway intents, prefix commands, plain data snapshots and `message.author.isBot`
- [Prefix commands](/docs/commands/): Typed argument conversion, built-in guards, cooldown stores, nested command groups and generated help
- [Messages, embeds and files](/docs/messages/): Replies, edits, [`EmbedBuilder`](/docs/api/js-ts/embedbuilder/), [`MessageBuilder`](/docs/api/js-ts/messagebuilder/), attachment uploads and downloads, direct messages and voice notes
- [Events and collectors](/docs/events-and-collectors/): Partitioned handler concurrency, reply and reaction collectors, paginated embeds and forum unread watches
- [Emoji, reactions and stickers](/docs/emoji-and-stickers/), [guilds and permissions](/docs/guilds-and-permissions/), [history and cache](/docs/history-and-cache/), [webhooks and OAuth](/docs/webhooks-and-oauth/) and [raw requests and events](/docs/raw-requests-and-events/) cover specialized community features and low-level escape hatches

## Build with Effect 4

Applications that already compose services with Effect 4 can import the native entry point from `@neontechspace/fluxerly/effect` instead of wrapping Promises by hand:

- [First Effect bot](/docs/effect-first-bot/): Install the matching Effect 4 peer release, open scoped clients and run a native `runBot` program
- [Scoped Effect workflows](/docs/effect-workflows/): Combine collectors, typed failure matching and structured concurrent reads inside a `Scope`
- [`FluxerClient` reference](/docs/api/effect/fluxerclient/): Provide the client as an Effect service with `FluxerClient.layer` or `FluxerClient.layerConfig`

## Test and diagnose locally

Verify command behavior, permission checks, rate limits and timers before connecting to Fluxer:

- [Testing a bot](/docs/testing/): Drive `createTestBot`, `createTestClient` and `createTestWorld` with deterministic fixtures and manual clocks under `node:test`
- [Effect application testing](/docs/effect-application-testing/): Replace application services with `Layer`s, control SDK timers with `TestClock` and provide [`FluxerTestClient`](/docs/api/effect-testing/fluxertestclient/)
- [Troubleshooting](/docs/troubleshooting/) and [Where do I…?](/docs/where-do-i/): Match log codes to concrete fixes, isolate command or connection issues and jump straight to any task

## Operate in production

Prepare a bot to stay online unattended across restarts, traffic spikes and community growth:

- [Production checklist](/docs/production-checklist/): Review runtime, secret handling, caching, drain budgets and pre-deploy verification in one place
- [Deploying](/docs/deploying/) and [self-hosted Fluxer](/docs/self-hosted/): Run under PM2, systemd or Docker, configure graceful stop timeouts and connect to custom Fluxer instances or proxies
- [Sharding and supervision](/docs/sharding/) and [application supervision](/docs/application-supervision/): Enable automatic sharding, resume sessions across restarts, coordinate multi-host rate limits and watch critical subscriptions
- [Reliability](/docs/reliability/), [configuration](/docs/configuration/) and [logging](/docs/logging/): Handle uncertain writes safely, tune bounded caches and emit structured JSON logs and diagnostics

## API reference

The [API reference](/docs/api/) covers every exported function, class, option and error across the default, Effect, testing and focused subpath entry points:

- [`Client` reference](/docs/api/js-ts/client/): Explore every namespace on the default client, or browse [methods by task](/docs/api/tasks/)
- [Edge workers, dashboards and previews](/docs/edge-and-dashboards/): Use zero-dependency [core builders and formatting](/docs/api/core/builders-and-formatting/) and Fetch-only [edge REST, OAuth and webhook clients](/docs/api/edge/edge/) in Workers, Convex and browsers
- Focused bot helpers: Plan capability invites with [permission preflight](/docs/api/preflight/roles-and-permissions/), sync persistent [interactive panels](/docs/api/panels/messages/), run [safe bulk permission updates](/docs/api/bulk/roles-and-permissions/), expose [health probes](/docs/api/health/logging-and-diagnostics/) and export [OpenTelemetry metrics](/docs/api/otel/logging-and-diagnostics/)
- [Fluxer endpoints](/docs/api/endpoints/): Match any bot HTTP route to its Fluxerly method or typed `client.rest.call` fallback
- [Error and log codes](/docs/codes/): Search every stable error code, failure reason and structured log record, or paste a log line to match it

## Voice

Gateway voice signaling works today for both community channels and private calls through `client.voice` (`join`, `joinAndWait`, `leave`, `leaveCall`, `disconnectAll`, `updateState`) alongside typed `voiceStateUpdate`, `voiceServerUpdate`, `voiceSignal` and `gatewayError` events, opt-in voice-state caching, stage channel controls, member voice actions and voice notes. Fluxerly covers voice signaling, states, caches and stage APIs only, with no LiveKit audio transport. Built-in audio transport waits for Fluxer's own native voice engine so bots avoid lock-in to a temporary media layer, and bots needing live audio today can pass the typed `voiceServerUpdate` grant straight to their own media client. See [voice controls and signaling](/docs/guilds-and-permissions/#voice-controls-versus-a-voice-connection)
