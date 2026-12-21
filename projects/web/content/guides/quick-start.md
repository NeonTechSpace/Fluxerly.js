---
title: Start a bot
navTitle: Quick start
description: Try !ping in a browser, test a bot locally without a token and connect it to Fluxer when ready
search:
    - getting started
    - hello world bot
    - first bot
    - my first bot
---

Open [Commands in the Playground](/playground/#commands), select **Run** and send **!ping**. The bot replies **Pong!** in a simulated channel. No account, token or installation is required

## Try a complete bot

1. In **Complete Bots**, choose **Tickets**. Run the bot and send `!ticket` as **Member**
2. Select the new ticket channel. In **World**, check who can view it. The requester and staff should have access. **Other Member** should not
3. Choose **Chat**, switch to **Moderator**, select the ticket channel and send `!close`. The ticket should disappear while the original channel remains

For a bot that reacts to events, choose **Welcome** and run it. Select **Events** and **Member Joined** to trigger a greeting without a second account

From **Code**, choose **Download Starter (.zip)** to keep the project. To include a test of the recorded steps, choose **Share** and **Download Tests**. Review the files and expected results, then run `npm install` and `npm test` in the extracted folder with a [supported Node.js LTS release](/docs/support-and-compatibility/#runtime-and-upgrade-requirements). Continue with [Test locally](/docs/quick-start/#test-locally) or [generate a fresh project](/docs/quick-start/#generate-the-project)

## Generate the project

For a new installation, use the latest patch of Node.js 26. To keep using Node.js 22 or 24, run `node --version` and check the [minimum for that release](/docs/support-and-compatibility/#runtime-and-upgrade-requirements)

The generator writes into the terminal's current folder, or into a folder named on the command line. Start in a new folder for the bot:

```sh
mkdir my-bot
cd my-bot
```

{{init}}

Pass a directory or pick a bundled example directly (`starter`, `small-bot`, `moderation`, `reaction-roles`, `tickets` or `welcome`), such as `npx @neontechspace/fluxerly init my-bot --example moderation`. Adding `--template js`, `--template ts` or `--template effect` skips the language prompt

The JavaScript and TypeScript starter templates write the bot shown below, and the Effect template writes the [Effect starter bot](/docs/effect-first-bot/). Each template adds a test, an `AGENTS.md` file and a `.env.example` with the settings the example uses. The generator creates `.env` if needed, installs dependencies and prints the remaining steps

The folder may already hold the `.env` and `.gitignore` that the [manual setup](/docs/quick-start/#2-save-the-token) describes. The command keeps the `.env` and its token, adds `node_modules` and `.env` to the `.gitignore` when they are missing and leaves the rest of that file as it is. When any other file that the command writes already exists, such as `package.json` or `bot.js`, it stops without writing anything

## Test locally

Leave the token blank. After installing dependencies, run the commands for the desired workflow in the project folder

| Task | npm | pnpm | Bun |
| --- | --- | --- | --- |
| Run the tests | `npm test` | `pnpm test` | `bun run test` |
| Open the local Playground | `npm run playground` | `pnpm run playground` | `bun run playground` |
| Chat in the terminal | `npm run simulate` | `pnpm run simulate` | `bun run simulate` |

Use the [simulator](/docs/cli/#simulate-a-bot-offline-with-simulate) to try a command from the chosen example. For the default starter, send `!ping`, then `:fault 403` and another `!ping`. The first reply arrives. The second send fails because the simulator denies permission. Type `:quit` to exit

## Connect a generated bot

[Create a Fluxer bot](/docs/create-a-bot/), copy the token while it is visible and invite the bot to a community. For a downloaded project, copy `.env.example` to `.env` first if needed. Set `FLUXER_BOT_TOKEN` in `.env` and fill in any [example settings](/docs/examples/). Run [the launch check](/docs/cli/#check-setup-offline-with-doctor) to catch missing settings locally

```command
{"kind":"exec","command":"fluxerly doctor --launch"}
```

Start the live bot with `npm start`, `pnpm start` or `bun run start`. The `dev` script also connects to Fluxer and restarts the live bot on each save. For the default starter, continue with [Try it](/docs/quick-start/#try-it)

## Set up the project by hand

These steps create the same bot without the generator

### 1. Install the SDK

Open a terminal in the bot's folder.
Create a `package.json` file in that folder:

```json
{
    "type": "module"
}
```

This lets the bot use `import` in Node.js

{{installation}}

When a coding agent helps write the bot, copy the SDK's rules for it into the project's `AGENTS.md`, which many coding agent tools read automatically. Run the same command again after updating the SDK

```command
{"kind":"agents"}
```

### 2. Save the token

For a live connection, [create a Fluxer bot](/docs/create-a-bot/) and save its token in a file named `.env` in the bot's folder:

```text
FLUXER_BOT_TOKEN=paste-the-token-here
```

Check that the file is named exactly `.env`. Some editors, such as Notepad, add `.txt` when saving, and Node.js cannot find `.env.txt`

Keep that file out of version control by adding this line to `.gitignore`:

```text
.env
```

### 3. Create the bot

Save this as <code data-example-filename>bot.js</code>.
The bot reads its token from `FLUXER_BOT_TOKEN` in the process environment, so the token never appears in the file

```js playground
{{starter:bot.js}}
```

The file exports the bot's options as `bot`. The `defineBot` function returns them unchanged and keeps the types of command arguments for TypeScript and editors. Running the file starts the bot with these options and the token, while a test can import `bot` without starting it. [Testing a bot](/docs/testing/) shows the test that the generator writes

### 4. Start it

Start the bot with the token's `.env` file:

```command
{"kind":"run","command":"node --env-file-if-exists=.env bot.js"}
```

When `FLUXER_BOT_TOKEN` is already set in the terminal, run the file without `--env-file-if-exists=.env` or keep the flag, which ignores a missing `.env` file

<details>
<summary>Set the variable in the terminal instead</summary>

In bash or zsh, run `export FLUXER_BOT_TOKEN="paste-the-token-here"`, then start the bot with `node bot.js` in the same terminal.
In PowerShell, run `$env:FLUXER_BOT_TOKEN = "paste-the-token-here"`, then `node bot.js`

The variable lasts until the terminal closes. The typed command can stay in the shell's history, so prefer `.env` on shared machines

</details>

## Try it

Once the bot is online, the terminal shows a line such as `Connected to Fluxer as MyBot in 1 community`. If it says instead that the bot is not in any community yet, open the link in that line to invite it

Type **!ping** in a channel the bot can read and reply to.
It should answer **Pong!**

The SDK skips messages from bots by default. The `commands` option routes a message that starts with the `!` prefix and a command name, such as `!ping`, to that command, and the bot ignores every other message

Press Ctrl+C to stop the bot. The SDK then stops the commands, closes the connection and finishes its cleanup before the program ends

## Keep going

Change `ping` or `Pong!` to customize the command or reply. Then choose a task:

- [Build a small bot](/docs/small-bot/): Combine commands, arguments, an embed, a welcome message, a permission check and a cooldown in one file
- [Structure a multi-file bot](/docs/multi-file-bot/): Split commands, groups, events, teardown and tests across modules
- [Learn the core concepts](/docs/core-concepts/): Clients, events, Results, caches and the gateway in plain terms
- [Review patterns that work differently](/docs/different-patterns/): Startup with `runBot`, no intents, prefix commands, plain data snapshots and explicit Results
- [Copy an example bot](/docs/examples/): Complete bots for moderation, reaction roles, welcomes and tickets
- [Send messages, embeds and files](/docs/messages/): Check reply results, edit messages and attach a file
- [Add prefix commands to a bot](/docs/commands/): Register actions with typed arguments and generated help
- [React to events and collect replies](/docs/events-and-collectors/): Distinguish joins from startup and build a bounded conversation
- [Operate a long-running bot](/docs/reliability/): Handle failures, cancellation and shutdown

The [client's message methods](/docs/api/js-ts/client/#messages) link to the full API reference for exact inputs and return values, and the [first-reply feature overview](/first-reply/) summarizes a single-file bot at a glance

<details>
<summary>If the bot does not reply</summary>

Check that `FLUXER_BOT_TOKEN` is set and that the bot can view the channel and send messages. Without a token, the bot stops at once with an error whose hint points to an unset environment variable, which also happens when the terminal is not in the bot's folder or `.env` was saved as `.env.txt`. Keep the terminal running when trying `!ping`

When a reply fails, the terminal shows a log line with the reason and a hint, such as a missing permission. Outside a terminal, such as in an editor's run panel, log lines are JSON. Add `FLUXERLY_LOG_FORMAT=pretty` to `.env` for readable lines there. A reply can fail after Fluxer has already posted it, for example when the response is lost, so do not send it again blindly

The [troubleshooting guide](/docs/troubleshooting/) helps tell command, connection and request failures apart. Never share a bot token or private message contents

</details>

<details>
<summary>What happens when something fails?</summary>

Requests such as `reply` return expected failures in a Result, which is either a success or a failure. Unexpected SDK faults can still reject the Promise

The command returns the reply's Result, so the SDK logs a failed reply and the bot keeps running

A failure that stops the whole bot, such as a rejected token, is logged once, and the process ends with exit code 1 so a shell or process manager can tell it from a normal stop. A missing token is logged with a hint and also ends the process with exit code 1, before the bot connects. The [core concepts](/docs/core-concepts/) page explains Results in more detail

</details>

<details>
<summary>Using TypeScript or Effect?</summary>

Choose TypeScript above to save this example as `bot.ts`. The code is the same, and Node.js runs it directly, without a compilation step, and removes the types without checking them

A generated TypeScript or Effect project needs no further setup to typecheck. It installs TypeScript 7 and the Node.js types, writes the `tsconfig.json` below and adds a `check` script that runs the compiler, as `npm run check`, `pnpm run check` or `bun run check`.
To typecheck a project set up by hand, install the Node.js types, which the SDK's types use for values such as the `AbortSignal` passed to handlers:

```command
{"kind":"dev","package":"@types/node"}
```

Install `typescript@7` the same way, as another development dependency. Then add a `tsconfig.json` next to the bot:

```json
{
    "compilerOptions": {
        "target": "ES2024",
        "module": "NodeNext",
        "types": ["node"],
        "strict": true,
        "noEmit": true,
        "allowImportingTsExtensions": true,
        "verbatimModuleSyntax": true,
        "erasableSyntaxOnly": true
    }
}
```

TypeScript only checks the code and writes no output, because Node.js removes the types itself. The last three settings keep the code in a form Node.js can run directly: Imports of other files may use their `.ts` extension, type-only imports need `import type`, and TypeScript features that generate code, such as `enum`, are reported. Run the check with `npm exec tsc`, `pnpm exec tsc` or `bun run tsc`

JavaScript can also use editor inference and optional `// @ts-check` without changing file extensions or adding a build step. Neither a compiler nor checked JavaScript is required to run the bot

The default API works with JavaScript and TypeScript. Effect is optional: The [Effect learning path](/docs/effect-first-bot/) introduces the native API and shows which Effect version to install

</details>
