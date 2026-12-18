---
title: Use the Fluxerly CLI
navTitle: CLI
description: Scaffold bots, check setup offline, verify tokens, simulate or hot-reload locally, look up error codes, triage failures, build invites and sync agent rules
search:
    - fluxerly doctor
    - fluxerly verify
    - fluxerly simulate
    - fluxerly dev
    - fluxerly codes
    - fluxerly triage
    - fluxerly invite
    - fluxerly agents
    - command line
---

The `@neontechspace/fluxerly` package ships the `fluxerly` CLI with subcommands for scaffolding, checking, verifying, simulating, hot-reload development, error code lookup, triage, invites and agent rules (`init`, `doctor`, `verify`, `simulate`, `dev`, `codes`, `triage`, `invite` and `agents`). Every subcommand accepts `--help` (`-h`) and `--flag=value` syntax, and `--version` prints the installed SDK version. The `init`, `doctor`, `codes` and `triage` subcommands run even on Node.js older than 26.13 so version mismatches report cleanly instead of crashing on load

Run installed subcommands with `npx --no`, `pnpm exec` or `bunx --no-install` so the package manager executes the local package rather than downloading an unscoped `fluxerly` package from npm. The [CLI tools feature overview](/cli/) summarizes each subcommand with example terminal output

## Generate a starter with init

Create a new JavaScript, TypeScript or Effect bot project from the default starter or a bundled example without replacing existing files, then install dependencies:

{{init}}

Pass a target folder directly or pick a bundled example, for example `npx @neontechspace/fluxerly init my-bot --example moderation`

Available options:

- `[dir]`: Optional target folder path (cannot be combined with `--dir`)
- `--template js|ts|effect`: Selects the JavaScript, TypeScript or Effect template without prompting
- `--example starter|small-bot|moderation|reaction-roles|tickets|welcome`: Scaffolds one of the bundled starter or example bots with its matching test
- `--dir <folder>`: Writes the project into `<folder>`, creating it if needed
- `--pm npm|pnpm|bun`: Selects the package manager instead of detecting the launcher
- `--no-install`: Skips package installation and prints the install commands instead

When run on Node.js older than 26.13, `init` still writes the project files and prints a warning advising an upgrade to Node.js 26.13 or newer before running the bot. The [quick start](/docs/quick-start/) walks through the generated files, `.env` setup and first run

## Check setup offline with doctor

Check project setup offline without printing secrets or contacting Fluxer. The `doctor` command verifies Node.js, ESM, `tsconfig.json` (catching legacy `moduleResolution` values such as `node`, `node10` or `classic`), TypeScript 7, `@types/node`, Effect peer range and local or hoisted `node_modules` drift. It also flags forbidden `require()` calls, deep `/dist/` or `/src/` imports, stale agent rule files, `.gitignore` gaps and unsafe `.env` token prefixes or file permissions (`chmod 600 .env`):

```command
{"kind":"exec","command":"fluxerly doctor"}
```

Available options:

- `--dir <folder>`: Targets a bot folder other than the current directory
- `--json`: Prints structured JSON check results (`schemaVersion`, `ok`, `summary`, `versions`, `checks`) for scripts or CI
- `--strict`: Exits non-zero when warnings or failures are found

## Verify credentials on demand with verify

Perform one opt-in, read-only check against Fluxer (`GET /users/@me` and `GET /gateway/bot`) using `FLUXER_BOT_TOKEN` from the environment or `.env` to confirm the bot account, recommended shard count and session start limits before deploying:

```command
{"kind":"exec","command":"fluxerly verify"}
```

This command never runs automatically, never prints token values and stops immediately without retrying if Fluxer answers HTTP 429

Available options:

- `--dir <folder>`: Targets a bot folder whose `.env` file should be read
- `--instance <url>`: Verifies against a [self-hosted Fluxer instance](/docs/self-hosted/) origin instead of hosted Fluxer
- `--timeout <duration>`: Bounds the entire verification run across discovery, `GET /users/@me` and `GET /gateway/bot` (milliseconds or seconds such as `5000` or `15s`, from 1 ms through 120 s, default 10 s)
- `--json`: Prints structured JSON verification output for scripts or deployment gates

## Simulate a bot offline with simulate

Boot a bot entry file interactively against a seeded in-memory `TestWorld` with no token, network or Fluxer account:

```command
{"kind":"exec","command":"fluxerly simulate"}
```

Type a message to send it as the active persona. Only delivered replies get a message ID. For example, after `:fault 403`, the starter's `!ping` shows one attempt and zero deliveries. After `:fault 429`, the retry delivers one reply. The `:react last` command always targets the last delivered reply

The generated examples use local fixtures in `simulate`, `dev` and exported tests. Live startup still requires the settings in `.env`

- In **Welcome**, `:emit GUILD_MEMBER_ADD` sends a join event for the seeded member
- In **Tickets**, `!ticket` opens a channel. After `:clock +1m`, another `!ticket` finds the open channel
- In **Reaction roles**, `:react 100 ✅` requests the notification role and `:react 100 ✅ remove` removes it

### Run a Script

Save one message or command per line in `session.sim`. Empty lines and lines starting with `#` are ignored

```command
{"kind":"exec","command":"fluxerly simulate --script session.sim --strict --json --export session.test.ts"}
```

An invalid script step reports its line and makes the script exit with code 1. The report covers the whole run, even across `:reset`

Both `--export` and `:export` refuse to overwrite existing files. The exported test imports the bot module and repeats the session's `simulateWorld` and `configureSimulate` setup, including REST fixtures

In strict mode, a one-shot HTTP fault can explain one matching failure in the step where it fired. The check still fails for a separate handler error or when multiple requests return the same failure status and the cause is ambiguous

### Simulator Commands

- `:persona <owner|moderator|member|dm>` (or `:as`): Switches the speaking persona
- `:react <id|last> <emoji> [add|remove]`: Emits a reaction add or remove event on a message
- `:emit <TYPE> [json]`: Emits a custom gateway dispatch into the bot
- `:fault <status> [METHOD /path]` and `:fault <disconnect|clear>`: Injects a one-shot HTTP fault (default `POST /channels/:id/messages`) or gateway disconnect, or clears active faults
- `:clock [+<duration>]`: Shows or advances the simulated manual clock (for example `:clock +30s`, `:clock +5m` or `:clock +1h30m`)
- `:reload [fresh]` reads the bot and its relative ES module imports from disk while keeping the current `TestWorld`. The `fresh` option resets the world
- `:rest [n]` and `:logs [n]`: Prints the most recent recorded REST requests or SDK log records
- `:world` and `:reset`: Inspects seeded IDs or resets the simulated community
- `:export [file]` prints a standalone `node:test` file that checks delivered replies. Supplying a filename saves it to disk instead
- `:help` and `:quit` (or `:exit`): Lists REPL commands or exits cleanly

Available options:

- `[entry]`: Path to the bot module exporting named `bot` or a default export (auto-detects `bot.ts`, `bot.js`, `src/bot.ts`, `src/bot.js`, index files or `package.json` `main`)
- `--dir <folder>`: Targets a bot folder other than the current directory
- `--mode auto|default|effect`: Chooses default or Effect test execution mode (default `auto`)
- `--persona owner|moderator|member|dm`: Sets the initial speaking persona
- `--script <file>`: Replays lines from a script file non-interactively instead of opening a prompt
- `--strict`: Exits with code 1 on invalid steps or unexpected bot failures, including failures reported to the bot's `onError` hook
- `--json`: Prints one JSON report for a script or piped commands. It includes `schemaVersion`, `ok`, `mode`, `summary`, `steps`, `failures` and `errors`. Each step separates send `attempts` from `delivered` messages and records the HTTP requests. Each failure marks whether it was `expected`
- `--export <file>` saves the session as a new `node:test` file on exit
- `--debug`: Lowers the simulated client's log level to debug so `:logs` captures Debug records as well

## Develop interactively with dev

The local playground and REST cost profiler run on `127.0.0.1` with a seeded in-memory `TestWorld`. Edits to the bot or its helpers in the entry folder reload the bot and its relative ES module imports. Installed packages stay loaded

```command
{"kind":"exec","command":"fluxerly dev"}
```

The browser UI exposes persona switching, fault injection, simulated clock controls, live REST, gateway and log timelines, one-click `node:test` export and per-turn REST cost warnings for excessive requests, duplicate `GET` reads and N+1 request loops

Available options:

- `[entry]`: Path to the bot module exporting named `bot` or a default export (auto-detects `bot.ts`, `bot.js` or project entry files)
- `--dir <folder>`: Targets a bot folder other than the current directory
- `--port <number>`: Sets the local HTTP port on `127.0.0.1` (default 4317)
- `--mode auto|default|effect`: Chooses default or Effect test execution mode (default `auto`)
- `--persona owner|moderator|member|dm`: Sets the initial speaking persona
- `--debug`: Lowers the simulated client's log level to debug
- `--no-open`: Skips opening the playground URL in the default browser

## Look up error and log codes with codes

Search Fluxerly's local code catalogue offline for SDK error codes (including concrete family codes such as `guild.rejected` or `connection.gateway.closed`), operation reasons and log record codes along with their meanings and suggested fixes:

```command
{"kind":"exec","command":"fluxerly codes message.send.rejected"}
```

Available options:

- `[query]`: Optional exact code, concrete family code or substring filter (omit to list all matching catalogue entries)
- `--kind errors|logs|reasons|all`: Limits lookup to error codes, log codes, operation reasons or all (default `all`)
- `--json`: Prints structured JSON code catalogue results for scripts or tooling

## Investigate failures with triage

Collect redacted project facts, `tsconfig.json` settings, proxy and `NODE_OPTIONS` hints, the pinned Fluxer commit and static `doctor` checks in one brief. When logs or command traces are attached, `triage` adds an automatic **Detected SDK codes** table alongside Fluxerly's triage playbook so a coding agent can separate application, Fluxer and SDK bugs:

```command
{"kind":"exec","command":"fluxerly triage"}
```

Available options:

- `[problem]`: Optional short description of what failed
- `--agent antigravity|claude|codex|opencode|t3code|other`: Chooses which coding-agent CLI to start, or `other` for a harness-agnostic prompt
- `--model <id>`: Passes a model identifier through to the chosen coding-agent CLI
- `--dir <folder>`: Targets a bot folder other than the current directory
- `--log <file|->`: Attaches the last 16 KB of a local log file or standard input (`-`), stripping ANSI codes, redacting secrets and refusing credential files
- `--run <command>`: Runs `<command>` once with `FLUXERLY_DEBUG=rest,gateway` and attaches redacted output
- `--timeout <duration>`: Sets the timeout for `--run` (for example `45s`, `60000` or `2m`, default 30 seconds)
- `--debug <categories>`: Overrides `FLUXERLY_DEBUG` categories used by `--run`
- `--print`: Prints the triage playbook and redacted context without launching an agent
- `--out <file>`: Writes the redacted Markdown triage brief to a file (mode `0600` on POSIX, refusing credential-like targets) without launching an agent
- `--json`: Prints structured JSON triage facts, doctor checks and detected SDK codes

For manual diagnosis steps without an agent, see [troubleshooting](/docs/troubleshooting/)

## Build an installation URL with invite

Generate a Fluxer bot installation URL offline from a decimal application ID, validating every permission name locally:

```command
{"kind":"exec","command":"fluxerly invite 1234567890123456789 --permissions ViewChannel,SendMessages,ReadMessageHistory"}
```

Available options:

- `--permissions <value>`: Accepts comma-separated permission names or a decimal bitfield
- `--from <file>`: Inspects a JavaScript or TypeScript bot file offline to compute least-privilege permissions from declared `capabilities`, `requireBotPermissions` guards or inferred SDK calls without executing the file
- `--instance <url>`: Targets a [self-hosted Fluxer instance](/docs/self-hosted/) origin instead of hosted Fluxer

For example, derive permissions directly from a bot entry file:

```command
{"kind":"exec","command":"fluxerly invite 1234567890123456789 --from bot.ts"}
```

See [create a bot](/docs/create-a-bot/#3-invite-the-bot-to-a-community) for application setup and community authorization steps

## Sync coding-agent rules with agents

Add, refresh or verify Fluxerly's bundled rules for coding agents after installing or updating the SDK:

```command
{"kind":"agents"}
```

Available options:

- `--target agents|skill|cursor|claude|gemini|copilot|all`: Chooses which agent instruction files to write (`copilot` manages `.github/copilot-instructions.md`)
- `--dir <folder>`: Targets a bot folder other than the current directory
- `--check`: Exits non-zero when target rule files are missing or out of date
- `--print`: Prints the Fluxerly rules section without modifying files
