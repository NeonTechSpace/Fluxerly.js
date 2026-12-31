---
title: Use the Fluxerly CLI
navTitle: CLI
description: Run fluxerly audit --json to check setup and invite permissions offline. Use fluxerly doctor --launch to find missing settings before connecting
search:
    - fluxerly doctor
    - fluxerly audit
    - audit --json
    - fluxerly verify
    - fluxerly simulate
    - fluxerly dev
    - fluxerly codes
    - fluxerly triage
    - fluxerly invite
    - invite --check
    - fluxerly agents
    - command line
---

The `@neontechspace/fluxerly` package includes the `fluxerly` CLI. Start with `init`, check the project with `audit` and try the bot with `simulate` in a terminal or `dev` in a browser. All four work without a bot token

Run `fluxerly` to see the commands by the moment they are for, and `fluxerly <command> --help` for the options of one. Reports start with their verdict, then name what needs a person. They wrap to the terminal width and use its own red, yellow and green. Set `NO_COLOR=1` for plain text. A misspelled command or option gets the name it probably meant

Every subcommand accepts `--help` (`-h`) and `--flag=value` syntax, and `--version` prints the installed SDK version. The `init`, `doctor`, `codes` and `triage` subcommands can report a version mismatch even when Node.js is too old to run the bot

Run installed subcommands with `npx --no`, `pnpm exec` or `bunx --no-install` so the package manager executes the local package rather than downloading an unscoped `fluxerly` package from npm

With `--json`, a failed command writes one object to standard output and exits with status 1. Read `error` for the masked message. A completed check keeps its usual report fields, while an argument or file error can return just the common fields

```json
{ "schemaVersion": 1, "ok": false, "error": "The --dir option requires a folder path" }
```

## Generate a starter with init

Create a new JavaScript, TypeScript or Effect bot project from the default starter or a bundled example without replacing existing files, then install dependencies:

{{init}}

The starter lists the first offline test separately from live setup. Install commands appear only for skipped or unfinished installs. Set `NO_COLOR=1` or `TERM=dumb` for numbered choices without cursor movement

Pass a target folder directly or pick a bundled example, for example `npx @neontechspace/fluxerly init my-bot --example moderation`

Available options:

- `[dir]`: Optional target folder path (cannot be combined with `--dir`)
- `--template js|ts|effect`: Selects the JavaScript, TypeScript or Effect template without prompting
- `--example starter|small-bot|moderation|reaction-roles|tickets|welcome`: Scaffolds one of the bundled starter or example bots with its matching test
- `--dir <folder>`: Writes the project into `<folder>`, creating it if needed
- `--pm npm|pnpm|bun`: Selects the package manager instead of detecting the launcher
- `--no-install`: Skips package installation and prints the install commands instead

If Node.js falls outside the installed SDK's version range, `init` still writes the project files and warns that the bot needs a [supported Node.js LTS release](/docs/support-and-compatibility/#runtime-and-upgrade-requirements). The [quick start](/docs/quick-start/) walks through the generated files, `.env` setup and first run

## Check setup offline with doctor

Check project setup offline without printing secrets or contacting Fluxer. The `doctor` command verifies Node.js, ESM, `tsconfig.json` (catching legacy `moduleResolution` values such as `node`, `node10` or `classic`), TypeScript 7, `@types/node`, Effect peer range and local or hoisted `node_modules` drift. It also flags forbidden `require()` calls, deep `/dist/` or `/src/` imports, stale agent rule files, `.gitignore` gaps and unsafe `.env` token prefixes or file permissions (`chmod 600 .env`):

```command
{"kind":"exec","command":"fluxerly doctor --offline --strict"}
```

Available options:

- `--dir <folder>`: Targets a bot folder other than the current directory
- `--json`: Prints structured JSON check results (`schemaVersion`, `ok`, `summary`, `versions`, `checks`) for scripts or CI
- `--strict`: Exits non-zero when warnings or failures are found
- `--offline`: Skips credential checks so a project can pass without a token. File permission checks still apply to an existing `.env`
- `--launch`: Requires `FLUXER_BOT_TOKEN` and values for blank, uncommented settings in `.env.example`. Names ending in `_ID` require decimal IDs

Choose either `--offline` or `--launch`. Both run locally. Launch and verification reject authorization prefixes and control characters in tokens. Only `verify` checks a token against Fluxer

The `node-engine` check compares the running Node.js version with the project's `engines.node`. The `sdk-version` check compares the installed package with the declared version range. Tags, workspace references and URLs give no concrete range to compare. The separate `sdk-version-drift` warning compares the CLI with the installed package

When a GitHub Copilot instructions file exists, doctor checks its Fluxerly section. Suggested repairs keep the selected `--dir`, including the workspace folder for inherited rules

When the bot crashed within the last 24 hours, the readable report ends with that and the command that explains it. The checks, their JSON and the exit status stay the same

The project scan covers up to 100 source files, three directory levels and 256,000 bytes per file. When the directory scan falls short, doctor also follows bounded local imports from the bot entry. A `source-scan` warning means some files still need manual review

### Compare Two Checks

Save the baseline with `npx --no fluxerly doctor --offline --strict --json > before.json`. After the upgrade, run `npx --no fluxerly doctor --offline --strict --compare before.json`. New and resolved findings use check IDs and statuses. The current report determines the exit status. Missing mode information, different modes or strictness, and ambiguous IDs skip the comparison with a reason

### Check Several Projects

List one project folder per line in `bots.txt`. Run `npx --no fluxerly doctor --offline --strict --projects bots.txt` to check each folder in order. Relative paths start in the working directory. A missing folder counts as a failure and the remaining projects still run

With `--json`, `projects` contains each `path` and its `report`. The summary counts passed and failed projects. Use `--dir` or `--compare` for a single project only

## Check a project with audit

Run the strict offline setup checks and inspect [invite permissions](/docs/cli/#build-an-installation-url-with-invite) together. The default check reads the source without running the bot. The first line names every failed check, also after a successful simulation. If the entry cannot be inspected, the report explains why a requested simulation was skipped

```command
{"kind":"exec","command":"fluxerly audit --json"}
```

Pass an entry such as `bot.ts` if automatic detection picks the wrong file. Use `--dir <folder>` to check another project. Review any gaps between the permissions the bot declares and those its code appears to use

For a trusted project, add `--script session.sim` to also [simulate a recorded set of steps](/docs/cli/#run-a-script). Simulation executes local code, including imports. The SDK supplies a fake Fluxer server, but application code can still access files, the network and environment variables. Each step has [two minutes](/docs/cli/#set-a-time-limit), which `--timeout <duration>` changes

## Verify credentials on demand with verify

Perform one opt-in, read-only check against Fluxer (`GET /users/@me` and `GET /gateway/bot`) using `FLUXER_BOT_TOKEN` from the environment or `.env` to confirm the bot account, that the gateway answers and which shard count Fluxer recommends before deploying:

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

Run a trusted bot against an in-memory `TestWorld` without a token or Fluxer account. Generated projects also provide `npm run simulate`

```command
{"kind":"exec","command":"fluxerly simulate"}
```

Type a message to send it as the active persona. Only delivered replies get a message ID. For example, after `:fault 403`, the starter's `!ping` shows one attempt and zero deliveries. After `:fault 429`, the retry delivers one reply. The `:react last` command always targets the last delivered reply

Generated examples supply local roles, channels and permission settings for `simulate`, `dev` and exported tests. Live startup still requires the settings in `.env`. Without an explicit `simulateWorld` or `bot.world`, the simulator estimates bot permissions from the source as `invite --from` does

- In **Welcome**, `:emit GUILD_MEMBER_ADD` sends a join event for the seeded member
- In **Tickets**, send `!ticket` as a member, then check [who can access the new channel](/docs/cli/#run-a-script)
- In **Reaction roles**, `:react 100 ✅` requests the notification role and `:react 100 ✅ remove` removes it

A message without an answer says why: A missing prefix, a nearby command name, a guard denial, a cooldown or a reply in another channel. Enter `:why` to see whether the bot tried to answer at all. Both use what was recorded during that message and never call the bot again

### Run a Script

Save one message or command per line in `session.sim`. Empty lines and lines starting with `#` are ignored. This **Tickets** session opens a private channel, lists channels visible to a different member and closes the ticket as a moderator

```text
:persona member
!ticket
:channel last
:persona outsider
:channel
:persona moderator
:channel last
!close
```

```command
{"kind":"exec","command":"fluxerly simulate --script session.sim --strict --json --export session.test.ts"}
```

Check the recorded channel access. The requester and moderator should see the ticket. The outsider should have no access. An invalid script step reports its line and makes the script exit with code 1. The report covers the whole run, even across `:reset`

A replay from `--script` prints every line of the script with what the bot did below it

In simulator and audit reports, `line` counts lines in the replay `script`. When a handler throws and its stack includes a project file, the failure also has a project-relative `source` such as `commands/ping.ts:14`

### Test an Expected Reply

A script can specify the intended reply even while the bot is broken

```text
!ping
:expect reply "Pong!"
```

Place the expectation immediately after the message. It requires exactly one delivered reply with the given text, written as a JSON string. A mismatch fails simulation and scripted audits. With `--export ping.test.js`, the test checks the intended text and retains checks for other actions and failures. Run `node --test --test-timeout=30000 --test-force-exit ping.test.js` again after fixing the bot

### Set a Time Limit

A handler that never finishes would keep a script waiting forever, so each step gets two minutes. A step that is still running then counts as stuck. The command names its line and what was still running, stops the bot, skips the remaining steps and `--export`, and exits with code 1. The bot's start and its `teardown` have the same limit, but always at least 30 seconds

Handlers with a slow database or service can need longer. Pass `--timeout <duration>` with a value from `50ms` to `60m`, such as `45s`, `60000` or `5m`

```command
{"kind":"exec","command":"fluxerly simulate --script session.sim --timeout 5m"}
```

- **What counts:** Only real time counts. A `:clock +24h` step passes in moments, and the limit starts over whenever the simulated clock moves, so hourly tasks that each take a while are fine
- **Effect mode:** A handler that sleeps or waits for another message does so in real time, so it can reach the limit
- **JSON report:** The stuck step has a `stuck` field with the limit in `limitMs`, the running `handlers`, unanswered `requests` and counts of `scheduledTasks` and `waitingEvents`
- **Piped commands:** The limit also applies to commands piped in with `--json`. A session at the prompt has none, and Ctrl+C ends it
- **Endless loops:** Code that never lets go of the process, such as a `while (true)` loop without a real wait, cannot be stopped this way. Give the CI job its own limit as well

An exported test leaves the limit to the test runner. Run it with `node --test --test-timeout=30000 --test-force-exit`, as `npm test` does in generated projects

### Finish a Run

The command waits for the bot's `teardown` before it exits. A timer, server or connection pool that is still open afterwards holds the exit for up to 5 seconds, so close them in `teardown`

Both `--export` and `:export` refuse to overwrite existing files. The exported test imports the bot and repeats its setup, including `simulateWorld`, `configureSimulate` and REST fixtures. It checks recorded effects such as reply destinations, channel access and role changes. Review those expectations before keeping the test. A recording can reproduce a bug just as easily as the intended behavior

In strict mode, a one-shot HTTP fault can explain one matching failure in the step where it fired. The check still fails for a separate handler error or when multiple requests return the same failure status and the cause is ambiguous. A simulated HTTP 500 after a write can leave delivery unknown. Strict mode and the exported test reject an unconfirmed write even when the fault was intentional

### Simulator Commands

- `:persona <name>` (or `:as`): Switches to `owner`, `moderator`, `member`, `dm` or a custom persona in the world
- `:channel [name|#name|id|last|default]`: Lists visible text channels, switches by name or ID, selects the last visible one or returns to the persona's default
- `:react <id|last> <emoji> [add|remove]`: Emits a reaction add or remove event on a message
- `:emit <TYPE> [json]`: Emits a custom gateway dispatch into the bot
- `:fault <status> [METHOD /path]` and `:fault <disconnect|clear>`: Injects a one-shot HTTP fault (default `POST /channels/:id/messages`) or gateway disconnect, or clears active faults
- `:clock [+<duration>]`: Shows or advances the simulated manual clock (for example `:clock +30s`, `:clock +5m` or `:clock +1h30m`)
- `:reload [fresh]` reads the bot and its relative ES module imports from disk while keeping the current `TestWorld`. The `fresh` option resets the world
- `:rest [n]` and `:logs [n]`: Prints the most recent recorded REST requests or SDK log records
- `:world` and `:reset`: Inspects seeded IDs or resets the simulated community
- `:export [file]` prints a `node:test` file that checks the recorded session. Supplying a filename saves it to disk instead
- `:help` and `:quit` (or `:exit`): Lists REPL commands or exits cleanly

Available options:

- `[entry]`: Path to the bot module exporting named `bot` or a default export (auto-detects `bot.ts`, `bot.js`, `src/bot.ts`, `src/bot.js`, index files or `package.json` `main`)
- `--dir <folder>`: Targets a bot folder other than the current directory
- `--mode auto|default|effect`: Chooses default or Effect test execution mode (default `auto`)
- `--persona owner|moderator|member|dm`: Sets the initial speaking persona
- `--script <file>`: Replays lines from a script file non-interactively instead of opening a prompt
- `--timeout <duration>`: Sets the [time limit for each step](/docs/cli/#set-a-time-limit) of a script or piped `--json` run (for example `45s`, `60000` or `5m`, default 2 minutes)
- `--strict`: Exits with code 1 on invalid steps, unexpected failures, observed capability violations or unconfirmed writes. Handling a failure with `onError` does not hide it from this check
- `--json`: Prints one report for a script or piped commands. Check `permissions.complete` for gaps in permission inspection and `permissions.enforced` for enforcement. Each step separates `attempts` from `delivered` messages and reports the channel, effects, operations, cost warnings and capability violations. Each failure marks whether it was `expected`
- `--export <file>` saves the session as a new `node:test` file on exit
- `--debug`: Lowers the simulated client's log level to debug so `:logs` captures Debug records as well

## Develop interactively with dev

Open the local Playground on `127.0.0.1` for a trusted bot. In generated projects, `npm run playground` starts this simulator. The separate `npm run dev` script starts the live bot

```command
{"kind":"exec","command":"fluxerly dev"}
```

Switch personas and channels, simulate a member joining, add or remove a reaction and inspect polls. For a custom gateway event, enter its name and JSON payload. The world view shows permissions. Chat reflects edits and deletions. Use the REST, gateway and log timelines to diagnose a missing reply, repeated reads or a separate request per member

Saving the bot or a local helper reloads the code. The community state survives edits unless the initial world settings change. If a world factory reads a changed value from an imported file, use Reset to apply the new starting state. Export a `node:test` file first. A reset reloads the files, starts a new world and clears the recording

Press Ctrl+C to stop the Playground. It gives a running action up to 5 seconds to finish, and a second Ctrl+C ends it at once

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

After a crash, run `npx --no fluxerly triage --log-only`. It reads the newest [crash file](/docs/logging/#read-what-happened-before-a-crash) the bot left in the project and shows the error, the bot's own line it came from and what went wrong before it. A brief for a coding agent includes a crash from the last 24 hours by itself, unless `--log` or `--run` brings other evidence

To read any other log locally, run `npx --no fluxerly triage --log night.log --log-only` or pipe it with `--log - --log-only`. The scan starts at the first whole record in the last 1 MiB and reports the byte offset. It understands the SDK's JSON records and its readable log, and finds a known code in a bot's own words too. Supervisor events stay in input order with their own child, shards and time, in UTC for JSON records and as logged otherwise. A long night is told from its end. Repeat summaries count separately. Logs can span runs, so a nearby record alone cannot prove the cause of an exit

For a saved JSON report from `evaluatePreflight`, run `npx --no fluxerly triage --preflight access.json`. The result uses `formatPreflightFix` for the recorded findings. Current permissions may differ

Both local modes skip project checks and agent startup. Add `--json` for structured results. Saved reports and project lists must be regular files of at most 1 MiB

A handoff requires a selection at the terminal or an explicit `--agent`. Piped input cannot select an agent. Use `--print` for a brief without a handoff

Printed and saved briefs open with the symptom, observed failure, detected codes and next checks, followed by project context and the playbook. JSON exposes the same summary in `evidence`. Simulator failure lines and parenthesized error codes count toward the code table

The `env-file` check reports whether the optional `.env` exists. Triage leaves credentials unchecked. Use `doctor --launch` for a local settings check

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
- `--log-only`: Reads `--log`, or the newest crash file without it, on this computer only
- `--run <command>`: Runs `<command>` once with `FLUXERLY_DEBUG=rest,gateway` and attaches redacted output. Ctrl+C or the timeout also stops the command and the processes it started, after up to 7 seconds for a clean shutdown. A second Ctrl+C ends them at once. On Windows, the timeout ends them without that extra time, and a process that ignores Ctrl+C itself keeps running
- `--timeout <duration>`: Sets the timeout for `--run` (for example `45s`, `60000` or `2m`, default 30 seconds)
- `--debug <categories>`: Overrides `FLUXERLY_DEBUG` categories used by `--run`
- `--print`: Prints the triage playbook and redacted context without launching an agent
- `--out <file>`: Writes the redacted Markdown triage brief to a new file (mode `0600` on POSIX, refusing existing files and credential-like targets) without launching an agent
- `--json`: Prints structured JSON triage facts, doctor checks and detected SDK codes

For manual diagnosis steps without an agent, see [troubleshooting](/docs/troubleshooting/)

## Build an installation URL with invite

Check a bot's permissions before requesting an invite. No application ID is needed when using `--from` with `--check` or `--json`

```command
{"kind":"exec","command":"fluxerly invite --from bot.ts --check --json"}
```

Available options:

- `--permissions <value>`: Accepts comma-separated permission names or a decimal bitfield
- `--from <file>`: Reads local JavaScript and TypeScript files, including imports and re-exports, without running them. Checks [`defineCapabilities` declarations](/docs/production-patterns/#declare-capabilities-and-audit-guilds-with-preflight), `requireBotPermissions` guards and SDK calls
- `--check`: Requires `--from`. Fails if inspection is incomplete or a declaration omits a required permission
- `--json`: Reports declared, inferred, missing and optional permissions, a decimal bitfield, warnings and the URL when available
- `--instance <url>`: Targets a [self-hosted Fluxer instance](/docs/self-hosted/) origin instead of hosted Fluxer

Declare a manifest separately from `defineBot`, for example `export const caps = defineCapabilities({ basePermissions: ["ViewChannel", "SendMessages", "ReadMessageHistory"] })`. Dynamic calls and installed dependencies can hide required permissions. Review the estimate and test the bot with [permission checks](/docs/testing/#seed-a-stateful-community-with-createtestworld) before granting access

To generate the invite, replace the example number with the decimal application ID and choose the entry file (`bot.js` for JavaScript)

```command
{"kind":"exec","command":"fluxerly invite 1234567890123456789 --from bot.ts"}
```

The **Welcome** example declares `ManageRoles` as optional in `optionalBotPermissions`. The check does not read `.env`. When `WELCOME_ROLE_ID` is set, add `--permissions ManageRoles` to the invite command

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
