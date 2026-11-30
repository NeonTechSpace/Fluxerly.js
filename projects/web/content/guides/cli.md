---
title: Use the Fluxerly CLI
navTitle: CLI
description: Generate a starter bot, check project setup offline, triage issues, build installation URLs and sync coding-agent rules
search:
    - fluxerly doctor
    - fluxerly triage
    - fluxerly invite
    - fluxerly agents
    - command line
---

The `@neontechspace/fluxerly` package ships the `fluxerly` command for project setup, offline verification, agent-assisted triage, installation URL generation and coding-agent rules. Pass `--help` or `--version` to inspect available commands and the installed SDK version

Run installed subcommands with `npx --no`, `pnpm exec` or `bunx --no-install` so the package manager executes the local package rather than downloading an unscoped `fluxerly` package from npm

## Generate a starter with init

Create a new JavaScript, TypeScript or Effect bot project without replacing existing files, then install dependencies:

{{init}}

Available options:

- `--template js|ts|effect`: Selects the JavaScript, TypeScript or Effect starter without prompting
- `--dir <folder>`: Writes the starter into `<folder>`, creating it if needed
- `--pm npm|pnpm|bun`: Selects the package manager instead of detecting the launcher
- `--no-install`: Skips package installation and prints the install commands instead

The [quick start](/docs/quick-start/) walks through the generated files, `.env` setup and first run

## Check setup offline with doctor

Verify Node.js version, ESM setup, `tsconfig.json`, TypeScript 7, Effect peer version, `AGENTS.md` freshness, `.gitignore` hygiene and `.env` token prefixes without printing secrets or contacting Fluxer:

```command
{"kind":"exec","command":"fluxerly doctor"}
```

Available options:

- `--dir <folder>`: Targets a bot folder other than the current directory
- `--json`: Prints structured check results for scripts or CI

## Investigate failures with triage

Gather redacted project facts, the pinned Fluxer server commit and Fluxerly's triage playbook to diagnose whether an issue comes from application code, Fluxer or the SDK:

```command
{"kind":"exec","command":"fluxerly triage"}
```

Available options:

- `[problem]`: Optional short description of what failed
- `--agent antigravity|claude|codex|opencode|t3code|other`: Chooses which coding-agent CLI to start, or `other` for a harness-agnostic prompt
- `--model <id>`: Passes a model identifier through to the chosen coding-agent CLI
- `--dir <folder>`: Targets a bot folder other than the current directory
- `--log <file>`: Attaches a redacted tail (up to 16 KB) of a local log file
- `--run <command>`: Runs `<command>` once with `FLUXERLY_DEBUG=rest,gateway` and attaches redacted output
- `--print`: Prints the triage playbook and redacted context without launching an agent

For manual diagnosis steps without an agent, see [troubleshooting](/docs/troubleshooting/)

## Build an installation URL with invite

Generate a Fluxer bot installation URL offline from a decimal application ID, validating every permission name locally:

```command
{"kind":"exec","command":"fluxerly invite 1234567890123456789 --permissions ViewChannel,SendMessages,ReadMessageHistory"}
```

Available options:

- `--permissions <value>`: Accepts comma-separated permission names or a decimal bitfield
- `--instance <url>`: Targets a self-hosted Fluxer instance origin instead of hosted Fluxer

See [create a bot](/docs/create-a-bot/#3-invite-the-bot-to-a-community) for application setup and community authorization steps

## Sync coding-agent rules with agents

Add, refresh or verify Fluxerly's bundled rules for coding agents after installing or updating the SDK:

```command
{"kind":"agents"}
```

Available options:

- `--target agents|skill|cursor|claude|gemini|all`: Chooses which agent instruction files to write
- `--check`: Exits non-zero when `AGENTS.md` is missing or out of date
- `--print`: Prints the Fluxerly rules section without modifying files
