# @neontechspace/fluxerly

## 1017.2.0

### Minor Changes

- e4cd39b: A bot started with `runBot` or a supervisor keeps its last 200 log records and writes them to `.fluxerly/crashes` with the error when it crashes. Credentials and values of secret environment variables are masked, the newest five files stay and version control ignores them. Set `logging.crashFile` to `false` to turn it off, or to `true` for a client from `createClient`

    `fluxerly triage --log-only` reads the newest crash by itself and shows the error, the bot's own line and what went wrong before it. A triage brief includes a crash from the last 24 hours, and doctor mentions it

- e4cd39b: A client warns with `lifecycle.eventLoopBlocked` when its process could do nothing else for two seconds or more, because events, replies and heartbeats wait meanwhile. The CPU time in `fields.cpuMs` tells a long loop from a call that waits. A connection lost within a minute after that names the length in `fields.blockedMs`

## 1017.1.0

### Minor Changes

- b1634f7: The CLI names the command or option that a misspelled one probably meant, wraps help and doctor output to the terminal width and returns a common `error` field on standard output when a command with `--json` fails

    Project checks compare Node.js and the installed SDK with the declared ranges, follow local imports and flag scan limits. Simulator and audit failures distinguish the application source from the replay line. Triage briefs start with the evidence and suggested checks

- c4974a1: ### Join Fluxer's new voice system

    Fluxer now lets bots join channels on its new voice system. Its servers need a media client that speaks QUIC and DAVE version 2, which the SDK does not have

    - **Join:** `client.voice.join`, `joinAndWait` and `updateState` accept `fluxerVoice: true` when the bot has such a client. A connection that moves keeps what it was opened with, so pass it on the first join. Without it, a join there still fails with `VOICE_E2EE_REQUIRED`
    - **Grants:** `VoiceServerUpdate` has `fluxerVoice`, `regionId` and `mediaTransport`. Check `fluxerVoice` before connecting, since a LiveKit client cannot use such a grant
    - **Lost voice servers:** When a server of the new system goes away, `voiceServerUpdate` delivers a grant with `fluxerVoice: true` and `endpoint: null`. `joinAndWait` never returns it
    - **Hints:** `VOICE_ENGINE_UNAVAILABLE` has its own next step

- b1634f7: The CLI can tell a supervisor log, in JSON or readable form, as a timeline that names where to look next, read a saved permission report locally, compare doctor checks and check several project folders in order

    The simulator says why a message got no answer, prints a replay line by line with what the bot did, and checks intended replies with `:expect reply "Pong!"` in scripts, audits and exported tests. Doctor and audit reports lead with the verdict, list only what needs a person and sum up the rest in one line. States appear in the terminal's own red, yellow and green, which stay readable on a light background. Running `fluxerly` alone shows the commands by the moment they are for. Starter setup offers numbered choices with `NO_COLOR` or `TERM=dumb`

- c4974a1: ### Follow Fluxer's soundboard switch for each community

    - **Where it is on:** Fluxer can switch the soundboard on for single communities. `soundboard` on `guildCreate`, `guildSync` and `guildUpdate` tells it for each one, and `instance.fetchExperiments` reports `assignments.fluxerVoice.soundboard` for the bot's own account
    - **Playing:** `client.soundboard.play` only works while the channel is on Fluxer's new voice system. A bot can play four sounds at once and then one every 1.25 seconds, and a channel takes eight in ten seconds from everyone together
    - **Type:** `guildUpdate` delivers the new `GuildUpdate` type, which is a `Guild` with `soundboard`

### Patch Changes

- b1634f7: Project reports mask credentials in dependency URLs and keep the selected folder in repair commands. Launch checks reject control characters in tokens and doctor flags outdated GitHub Copilot rules

    Triage recognizes simulator codes, distinguishes an optional `.env` file from checked credentials and includes the context in portable briefs. Audits explain skipped simulations and end with the overall result

    Piped or unattended triage no longer starts an installed agent without an explicit selection

- a29c2ee: The edge client no longer slows down when an instance address contains a very long run of slashes
- c4974a1: ### Match Fluxer's newest limits

    - Embed timestamps end with the year 9999, and later ones fail locally with reason `input`
    - The test world refuses an edit that would leave a message without text, embeds, files and stickers, as Fluxer does with `CANNOT_SEND_EMPTY_MESSAGE`
    - The resolved instance reports what its status page serves for programs as `appPublic.branding.statusPageFormat`
    - `errors` hints and guides say when the soundboard is off for one community, and when an edit would leave a message empty

## 1017.0.0

### Major Changes

- 3ef9ccc: ### Stop reporting made-up facts about people who log in

    `OAuthClient.fetchUser` returned private fields that Fluxer fills with the same placeholder for everyone. A login page could read that a person has no two-factor authentication, is not staff or has an unverified address, although Fluxer had not said so. `OAuthUser` now has only the fields that carry real information:

    - **Kept:** The public user fields, `bio`, `pronouns`, `accentColor`, `banner` and `bannerColor`, and `email`, which is null without the `email` scope
    - **`verified`:** Present only together with an address, so request the `email` scope and check `email` first
    - **`premiumType`:** Now the person's real value, or null when Fluxer withholds it
    - **Removed:** `mfaEnabled`, `nsfwAllowed`, `premiumSince`, `isStaff` and the other private fields

    The edge client's `fetchCurrentUser` also leaves out `verified` when there is no address

    **Remove code that reads a removed field.** No scope provides them. Code that types the result as `SelfUser` still compiles, but those fields are now undefined, so change the type to `OAuthUser`

### Minor Changes

- 3ef9ccc: ### Understand joins and moves that Fluxer's new voice system refuses

    Fluxer is testing its own voice system, which bots cannot join yet. A join there fails with `VOICE_E2EE_REQUIRED`, and the error used to suggest checking permissions and limits

    - **Clear next step:** The hint of a refused `joinAndWait` now says that the channel runs on the new voice system and that retrying does not help. Peer-to-peer channels and missing voice servers have their own hints as well
    - **Check before joining:** `VoiceState.isFluxerVoice` tells whether a connection is on the new system, and `GuildFeatures.FluxerVoice` marks communities whose empty channels start there. The resolved instance and `instance.fetchExperiments` report whether the new system is on as `fluxerVoice`, and the raw `gatewayError` data has `fluxer_voice`
    - **Refused moves:** `members.move` reports `voiceMovePeerToPeer`, `voiceMoveTargetUnsupported` and `voiceMoveAgeRestricted` as `apiError.code`. **Code that checks for `userNotInVoice` to detect a peer-to-peer channel** has to check for `voiceMovePeerToPeer`, because Fluxer changed its answer
    - **Stage voice states:** `gateway: { flags: { stageVoiceStates: true } }` asks for the voice state of every stage listener, where the instance has the new system on. `shardReady` reports in `stageVoiceStates` whether Fluxer honors it. A stage join can then wait up to 60 seconds in line, so give `joinAndWait` a longer `timeoutMs`
    - **Quiet acceptance:** `voice.updateSelfState` accepts `silent`, which leaves out the stage's notice when it accepts an invite to speak. It acts only on the new system

- 3ef9ccc: ### List, add and play soundboard sounds

    The new `client.soundboard` manages a community's soundboard and plays its sounds:

    ```ts
    const sounds = await client.soundboard.fetchAll(guildId)
    if (sounds.isOk() && sounds.value[0]) await client.soundboard.play(voiceChannelId, sounds.value[0])
    ```

    - **Methods:** `fetchDefaults`, `fetchAll`, `fetch`, `fetchSource`, `create`, `edit`, `delete` and `play`. New sounds are MP3 or OGG files of at most 512 KiB and 5.2 seconds. `assets.soundboardSound` builds the address of a sound's audio file
    - **Events:** `voiceChannelEffectSend` arrives when someone plays a sound where the bot has a voice connection. `guildSoundboardSoundCreate`, `guildSoundboardSoundUpdate`, `guildSoundboardSoundDelete` and `guildSoundboardSoundsUpdate`, whose `changed` list holds only the changed sounds, report changes, and `guildCreate` lists a community's `soundboardSounds`
    - **Is it on:** `soundboard` in the resolved instance, which `client.instance` and `discoverEdgeInstance` report
    - **Permissions:** `UseSoundboard` and `UseExternalSounds`, with labels, audit log actions, community features, error codes and `errors.isNotFound(error, "soundboardSound")`

    Fluxer switches the soundboard on for a whole instance and has it off on fluxer.app for now. Until then the methods fail with HTTP 404 and a hint that says so, and Fluxer accepts the two permissions in roles and overwrites without storing them. The methods follow Fluxer's server code and have not run against a live soundboard yet. To play a sound, the bot's own media client must be connected to the voice channel

- 3ef9ccc: ### Start and recover bots with many shards

    - **Automatic shard count:** `sharding: "auto"` and a supervisor with `totalShards: "auto"` now use the count Fluxer recommends, one shard for every 1,000 communities, instead of one for every 2,000. **A bot with more than 1,000 communities starts with more shards after this update**, so its saved sessions start new once. Set a number to keep a fixed count
    - **Growing past the limit:** When Fluxer asks for more shards with close code 4011, the bot moves to at least two and a half times as many, so it does not have to move again soon
    - **Startup of many shards:** A shard waits for its turn before it connects. Bots with more than about 40 shards lost connections with close code 4003 while they waited, and could fail to start
    - **Coordinators:** `sharding.identify` and the supervisor's `identify.coordinator` are asked before a shard connects rather than right before Identify. A permit that has not settled after two minutes counts as failed, so one call that hangs cannot keep a bot offline
    - **Sounds once per bot:** `entranceSoundPlay` arrives once, on the shard that owns the community, instead of once on every shard. A client that runs only some shards receives it for their communities. `raw` still has every copy

### Patch Changes

- 3ef9ccc: ### Correct limits and descriptions

    - `members.timeout` accepts Fluxer's full limit of 365.25 days instead of 365
    - `fluxerly verify` shows the shard count Fluxer recommends and no longer prints a number of remaining sessions, which Fluxer always reports as the same constant
    - `fluxerly invite` and `fluxerly audit` ask to check permissions for `soundboard.edit` and `soundboard.delete`, and `createDryRunTransport` answers created emoji and stickers and all soundboard writes
    - Comments now say that `members.setMute` and `members.setDeaf` work for members outside voice, that moving a member needs no permission of that member in the destination, that bots cannot take part in peer-to-peer voice, how many voice connections a channel allows, and when a stage speaker differs from an invited listener
    - The stage example in the guides returns the grant that lets the bot speak. Promoting the bot replaces the first grant

- 3ef9ccc: ### Match voice joins with their own answers

    - **Refusals of other joins:** `voice.joinAndWait` could fail with the refusal of a `voice.join` or `voice.updateState` that the bot sent at the same time, and then drop its own grant. Fluxer's refusals name no channel, so while Fluxer has not answered another join yet, `joinAndWait` now waits until it is clear whose refusal it was, for at most 30 seconds, and reports it at its deadline at the latest
    - **Busy stages:** When Fluxer queued a stage join, `joinAndWait` waited for a grant that never came. It now sends the join again when Fluxer asks for it, until `timeoutMs`. Code that did this by itself after a timeout can stop
    - **Joins repeated after a timeout:** When Fluxer answered a timed-out join and its repeat with one grant, the repeat timed out as well. It now returns that grant three seconds later

- 3ef9ccc: Update the SDK runtime dependency `ws` from `8.23.2` to `8.23.4`

## 1016.1.0

### Minor Changes

- c316f6a: ### Stop running into the same unknown limit

    Fluxer can refuse requests without saying which limit was reached, for example when a big job sends hundreds of requests a minute. The bot then waits as asked, but it used to go on at full speed and could be stopped again and again, sometimes for five minutes each time

    - **Slower for a while:** After such a refusal, a bot that sent more than 60 requests in the last minute goes on at three quarters of that speed, gets faster every minute and is back at full speed after about 38 minutes. In a simulated job of 4,000 requests against a limit that blocks for five minutes, the bot was stopped 2 times instead of 15 and finished in 26 minutes instead of 77
    - **Visible in the logs:** The record of the refusal says how many requests a minute the bot starts with, and `diagnostics().rest.rateLimitHold` has reason `client` while requests wait for the slower pace

    Quiet bots never slow down, and limits that Fluxer names do not cause it either. No code needs to change

## 1016.0.0

### Major Changes

- a3f9966: ### End scripts that get stuck

    `fluxerly simulate --script` no longer waits forever for a handler that never finishes. Each step gets two minutes of real time. A step that is still running then ends the run with exit code 1, also without `--strict`, and the message names its line and what was still running, such as a command, a scheduled task or a request. With `--json`, the step has a `stuck` field with the same facts. Commands piped in with `--json` and `fluxerly audit --script` have the same limit, and so do the bot's start and `teardown`, with at least 30 seconds

    **Check scripts with steps that take longer than two minutes.** Pass `--timeout <duration>`, such as `--timeout 5m`, to `simulate` or `audit`. Time that `:clock` skips does not count. In Effect mode, a handler that sleeps or waits for another message does so in real time

    Sessions at the prompt have no limit. An exported test leaves its limit to the test runner, such as `node --test --test-timeout=30000 --test-force-exit`

### Minor Changes

- cfa25b9: ### Split long messages without breaking code blocks

    `text.split` accepts `keepCodeBlocks: true`. A piece that ends inside a code block closes it, and the next piece opens it again with the same fence and language, so long answers from an AI model, logs and other Markdown stay readable over several messages:

    ```ts
    text.split(answer, { maxLength: MessageLimits.content, keepCodeBlocks: true })
    ```

    A block that fits into one piece stays whole, and a longer one is cut between its lines. Cuts also avoid inline code, links, mentions, custom emoji and timestamps where possible. Blocks in quotes, lists and spoilers work too. Without the option nothing changes, and the pieces still join back to the exact input

    `renderCard` and the generated command help now do the same when they split text that contains a code block. Previously the cut parts showed as plain text, and mentions inside them worked again. Cards and help without a code block are split as before

- 9af5ff3: ### Use reaction radios and action bars in Effect bots

    `createReactionRadioEffect` and `createReactionActionBarEffect` from `@neontechspace/fluxerly/panels` work like `createReactionRadio` and `createReactionActionBar`, with callbacks that return Effects. The failures and services of every callback stay in the types. The `attach` Effect subscribes in the current scope, closing the scope or shutting down the client interrupts running callbacks, and a failed callback reaches `onError` or the log like any other event handler

- 9af5ff3: ### Keep a reaction radio's role in step with the message

    - **Take a role back with `onDeselect`:** The new radio callback runs when a user's choice is gone and no other choice replaced it. Give a role in `onSelect` and take it back here. Both run in order for each user, also for a reaction from before a restart, which a separate `messageReactionRemove` handler with `isSelfEcho` cannot guarantee
    - **Fewer lost picks:** For a user it does not know yet, the radio now reads which other options they have, with one request each, and removes only those. It used to remove every other option without looking, which could take a second pick made in that moment. A radio attached to a client now also notices a second pick while the first one is still being processed
    - **Lost picks are visible:** A removal that is already on its way to Fluxer can still take a reaction the user adds again. The earlier choice then stays, `onSelect` does not run for the lost pick, the outcome of `handle` has `skipped: "lost"` and `onDeselect` runs with the reason `lost`. A pick that the user takes back before its turn is skipped as well
    - **Own handlers keep the order:** The `handle`, `handleBatch` and `handleRemove` methods now take the arguments of an event handler, so `client.on("messageReactionAdd", radio.handle)` or `radio.handle(reaction, signal, context)` passes the event context on. The radio then knows which event came first when a slow handler runs a removal after a newer pick. In the Effect API the context is the second argument. Bots that use `attach` need no change. A bot that calls these methods itself should pass the context, because without it a late `handleRemove` cancels a newer pick of the same emoji
    - **Returned errors count:** An action, `canSelect`, `onSelect` or `onDeselect` callback that returns an Err result now fails like one that throws, so the error reaches `onError`. In JavaScript, an Err returned from `canSelect` used to accept the pick

    The reads need no new permission. Custom clients without `messages.fetchHasReaction` keep working, but still remove other options without looking. An offline test that expects a removal request for each other option on a first pick now sees reads instead

- ebf1cb8: ### Test webhooks offline

    A `TestWorld` now holds webhooks and answers every webhook operation as Fluxer does, with its permissions, limits, tokens, error codes, audit log entries and events. The bot can create, list, edit, move and delete webhooks, and webhook messages are ordinary messages that the bot can read, answer, react to, pin and delete. They work in threads and forum posts too

    - **Seeding:** Pass `webhooks` to `createTestWorld` or an extra community, and read them from `world.webhooks` and snapshots. The new `fixtures.webhook()` builds one with a made-up token, and `WireMessage` describes `webhook_id`
    - **Webhook clients:** The new `transport` of test clients and bots lets other clients reach the world, as in `createWebhookClient({ id, token, transport: test.transport })` or `createEdgeWebhookClient({ id, token, fetch: test.transport.fetch })`
    - **Existing stubs:** A `rest.respond` handler for a webhook route still wins over the world when it is registered after it, as with `createTestBot({ world })`. After a manual `world.install(test.rest)`, register such a stub later than the world. Without one, webhook requests in a world now succeed or fail by Fluxer's rules instead of always returning HTTP 404
    - **Delivered reactions:** The world now stores reactions that a test delivers with `emit`, so later requests see them. A total that the test seeded on the message stays as it is
    - **Hidden threads:** With `syncGateway`, thread events of channels that the bot cannot see no longer arrive, as on Fluxer

    In a world, the author of a webhook message is no longer an account that `users.fetch` finds, deleting such a message names no author in `messageDelete`, and answering it mentions nobody, as on Fluxer

### Patch Changes

- a3f9966: ### Use the CLI in linked folders

    - **`fluxerly invite --from`:** Finds the bot when its folder is reached through a link, as temporary folders on macOS are. Previously it reported that the file was outside the project
    - **`fluxerly dev`:** Reloads after a change to a local helper in such a project. Previously only changes to the entry file were noticed

- a3f9966: ### Fix CLI gaps on Windows

    - **`fluxerly triage --run`:** Ctrl+C now waits up to 7 seconds for the command to shut down cleanly, as on Linux and macOS. Previously `triage` ended first and left the command running
    - **`fluxerly simulate --export`:** A test exported to another drive than the bot now imports it by its full address. Previously the import path was invalid

- cfa25b9: ### Show any text as code

    - **Inline code:** `format.inlineCode` shows two or more backticks in a row as inline code. Previously the result came out as a code block. Spaces and backticks at the edges now appear without an extra space next to them. Tests that compare the exact string for such text need the new form
    - **Safe values:** Text from users can no longer leave `format.inlineCode` through a line break or its length, and an empty value no longer pairs its backticks with the next one. Each line break becomes a space, and text over 4,096 bytes becomes several spans. `format.codeBlock` puts text over 1,000 lines into several blocks, because Fluxer shows a longer one as plain text with working mentions
    - **Hidden characters:** `format.inlineCode`, `format.codeBlock` and `format.stripMentions` handle form feeds and U+202E. Fluxer removes both from a message, which could complete a fence or a mention that the helper had not seen
    - **Markdown preview:** `parseFluxerMarkdown` and `resolveMentions` read code by Fluxer's own rules, so a dashboard shows the same code as the app. This covers closing fences, fences that never close, quotes, lists, spoilers, spaces inside inline code, bold or other marks that end inside inline code, and link labels whose bracket sits in inline code, which are text
    - **Test worlds:** Messages in a test world read code by the same rules, so a mention next to a fence that Fluxer does not read as code now notifies there too

- 0b72e1a: ### Shut down from a collector callback

    An `onMessage` or `onReaction` callback in the default API can now `await client.shutdown()`, with or without `drainMs`. Previously the callback and the shutdown waited for each other forever. The collector ends with `ClientClosedError`, as in the Effect API, and nothing is reported as a failed callback

    Awaiting something chained on the shutdown works as well, such as `await client.shutdown().map(report)`. Shutdown still waits for a callback that starts it and awaits neither the shutdown nor what is chained on it, so other awaited work, such as saving data, finishes first. An `await` in a function that the callback calls counts as its own, even when nothing waits for that function. Cleanup failures are still logged and reject with `SdkDefect`

- 9af5ff3: ### Keep one message when panel syncs overlap

    Two `syncPanel` or `syncPanelEffect` calls for the same new panel no longer post two messages. Syncs of one channel through the same client now run in the order they were called, so the second one loads the ID that the first one saved and edits that message. The content of the last call stays, and a failed or cancelled call does not stop the ones after it. Different panels in one channel still get their own messages, but their syncs also run one after another now, so many panels in one channel take longer in total

    A sync waits up to 30 seconds for the one before it and then goes ahead. A `loadMessageId` or `saveMessageId` callback that never settles therefore delays its channel once and does not block the other panels

    Read the storage inside `loadMessageId`, because an ID read before the call misses what the first sync saved. Several processes that manage the same panel still need a shared lock

- 0b72e1a: ### Share rate limits between hosts without long waits

    Bots on several hosts that share one `RateLimitCoordinator` server no longer pause for seconds while Fluxer still accepts requests. The server now follows Fluxer's refills for all hosts together, as each client already does on its own, and hosts meet fewer HTTP 429 responses. Upgrade the coordinator server and the bot hosts to get the full effect

    - **Every immediate grant has a `requestId`:** The server matches each report to its grant, so late, lost and reordered reports cannot add requests that another host used. When a host stops without reporting, its requests count as possibly spent for up to 30 seconds
    - **Older hosts keep working:** Hosts that send no `requestId`, from before 1013.0.0, wait as before. New hosts also work with an older server
    - **Custom coordinators need no change:** One that returns a `requestId` with every immediate grant can count requests in flight the same way. If a newer rate limit holds a granted request back, the client now keeps a grant with an ID for up to 5 seconds instead of asking for another one

- b04064c: ### Wait less for rate limits after slow or lost answers

    - **A lost request costs one refill:** When it used the last free request of a rate limit, the bot tries again after one refill instead of the full reset
    - **A slow answer no longer holds up the others:** While a limit is used up, the bot sends one request for each refill and no longer waits for the previous answer first. Other answers that show free requests end the wait at once
    - **Fewer HTTP 429 responses:** Requests that got no answer count when the bot works out how long a used-up limit takes to refill
    - **Fewer timeouts under constant overload:** A request that waited for a rate limit until less time was left than the fastest recent answer took now fails with reason `rateLimit` and outcome `notDispatched`. Previously it was sent and usually ended in a timeout with outcome `unknown`

## 1015.0.0

### Major Changes

- 190861d: ### Allow every mentioned user or role

    `AllowedMentions.users` and `AllowedMentions.roles` accept `"all"` next to a list of IDs, in both clients, webhook clients and Edge webhooks. Whole categories combine freely, such as `{ users: "all", roles: "all", everyone: true }`. Fluxer refuses listed IDs together with a whole category, so that combination still fails before sending

    Code that reads `users` or `roles` from an `AllowedMentions` value must now handle the string `"all"` as well as an array. Code that only sets them needs no change

- 190861d: ### Keep mentions when editing a message

    Channel, webhook and Edge webhook edits without `allowedMentions` no longer remove the message's stored mentions. Previously every edit removed them, even one that only changed flags, so the message lost its highlight and its place in mention searches. This replaces the rule from 1012.0.0 that edits select no mentions by default

    **Check every edit that contains text from users.** An edit with new text or embeds now stores the mentions in the resulting text, including `@everyone` when the bot may mention everyone. The app highlights them, but edits never notify anyone. Pass `allowedMentions: AllowedMentions.none` to such edits to keep highlights off, as sends do by default. TypeScript does not point these places out

    Webhook edits store user mentions this way, but no role or everyone mentions. Reaction pages keep mentions off on every page, and synced panels keep them off unless the panel sets `allowedMentions`

- 190861d: ### See why Fluxer refused a request

    - **Blocked networks:** A banned or refused IP address now has the `apiError.code` `networkBlocked`, for `GLOBAL_IP_BANNED`, `GLOBAL_IP_TEMPORARILY_BANNED` and `GLOBAL_NETWORK_NOT_ALLOWED`. The hint points at the host's network instead of the bot's permissions, and automatic sharding no longer blames the community count at startup
    - **Limits:** `apiError.limit` holds the number Fluxer applied, for example for roles, invites, webhooks, badges, forum tags, threads and group conversations
    - **Group conversations:** When `directMessages.openGroup` is refused, `apiError.refusedRecipients` names each refused account with the reason
    - **Message history:** The hint for `UNKNOWN_MESSAGE` names the Read Message History permission. Without it, Fluxer answers replies, reactions and message reads as if the message did not exist. `fluxerly invite --from` asks for it when a bot replies, reacts or reads messages
    - **Missing permissions:** `details.requiredPermissions` and the hint no longer suggest View Channel where Fluxer would have answered `UNKNOWN_CHANNEL`, so a refused send names Send Messages alone

    Exhaustive switches over `ApiErrorCode` or `ApiProviderCode` must handle the new values

- e9bbdcb: ### Keep existing files with `triage --out`

    The `fluxerly triage --out` command refuses a file that already exists, before it runs a `--run` command. Previously a path such as `bot.js` or `package.json` was replaced without a warning. A script that writes to the same brief on every run must delete the old file first or choose a new name

- 72cd592: ### Keep `CHANNEL_DELETE` while the voice state cache is on

    Creating a client with `cache.voiceStates` and an explicit `gateway.ignoredEvents` list that names `CHANNEL_DELETE` now fails with a `ConfigurationError`, as it already does for the channel cache. Without that event, people stay listed in a voice channel the bot can no longer see. Remove `CHANNEL_DELETE` from the list, or use `ignoredEvents: "auto"`

- 190861d: ### Accept more values that Fluxer accepts

    - **Webhook URLs:** `parseWebhookUrl` and every `fromUrl` accept a self-hosted webhook URL with any API path before `/webhooks`, such as `https://api.example.com/webhooks/{id}/{token}`. The new `apiBaseUrl` field of the parsed URL holds the API address when the path is not `/api`, and the Edge client uses it. Hosted Fluxer URLs still need `/api`
    - **Times:** Embed timestamps accept Unix epoch milliseconds, such as `timestamp: Date.now()`. Code that reads `EmbedInput.timestamp` must now handle a number as well as a string. Embed timestamps and archived-thread cursors accept offsets such as `+0200` and times without an offset. Pin cursors accept any time that `Date.parse` reads. Include an offset, because Fluxer reads a time without one in the server's own timezone
    - **Edge OAuth:** `exchangeCode`, `refreshToken` and `revokeToken` return `invalid_input` when the client has no `clientSecret`, instead of sending a request that Fluxer always refuses

### Minor Changes

- 190861d: ### Read the audit log without a filter

    `auditLogs.fetchPage` and `auditLogs.iterate` no longer require `userId` or `actionType`, and `fetchPage(guildId)` returns the newest 50 records

    During an unfiltered read, Fluxer merges neighboring message deletions by one person in one channel into a single `MessageBulkDelete` record with a new ID. Fluxer makes the same change itself about a minute after a deletion. Filter by `actionType` to read every deletion or to scan the log without gaps

- 8da200f: ### Keep group cooldowns free when a command is refused

    A command that its own cooldown refuses no longer uses up the cooldown of its group, so a refused `!shop buy` leaves `!shop list` usable. The same applies when a cooldown store fails. The router's own store and `commands.memoryCooldowns()` support this without changes

    A custom cooldown store can add `releaseClaim(request, claim)` to get the same behavior. Remove the key only while it still holds that claim. Stores without the method keep working, and their earlier claims last until they expire

- e1cc0cb: ### Test replies, mentions, attachments and reactions offline

    Messages in a test world now carry what Fluxer returns. Replies name and include their target, forwards carry a copy, uploads appear as attachments and fetched messages include reaction totals with the bot's own share. Sends, fetches, history and gateway events agree

    `say("<@id> help")` and typed messages in `fluxerly simulate` and `fluxerly dev` now fill in mentions from the text, so a bot that answers when mentioned works offline. Everyone counts only when the persona has Mention Everyone. Pass `message: { message_reference }` to `say` to type a reply

    Pins, new threads and renamed threads also add the notice Fluxer posts in the channel. `WireMessage` describes the new fields, including `message_reference`, `referenced_message` and `reactions`

    Messages and accounts that a test delivers with `say`, `emit`, `replay` or `react` become part of the attached world, so the bot can answer, react to or ban them. Embed times read back in UTC with milliseconds, as Fluxer returns them

### Patch Changes

- 8da200f: ### Let guarded commands ban someone who already left

    `guards.canManage` passes a target that Fluxer confirms is not a member of the community, because Fluxer compares ranks only between members. Commands such as `!ban` and `!tempban` in the moderation example used to fail with `UNKNOWN_MEMBER` for a raider who had just left

    Kicks, timeouts and role changes still fail with `UNKNOWN_MEMBER` for that user. The guard still stops the command when the invoking member is missing or when any other read fails

- e9bbdcb: ### Stop and exit CLI commands reliably

    - Pressing Ctrl+C or ending `fluxerly triage --run` stops the launched bot and every process it started. Previously the bot could stay connected in the background and answer twice after a restart. On Linux and macOS the bot gets up to 7 seconds to shut down, also when `--timeout` ends the run
    - The `fluxerly dev` command stops even when a handler never finishes. It waits up to 5 seconds, and a second Ctrl+C ends it at once
    - The `fluxerly simulate` and `fluxerly audit` commands exit after a run even when the bot file leaves a timer, server or connection pool open. They write all output first, keep their exit codes and give leftover work up to 5 seconds. Close such resources in `teardown` to exit without the wait
    - The `fluxerly simulate` prompt runs lines typed or pasted while a step is still running, and Ctrl+C interrupts a step that never finishes
    - The `fluxerly triage` command stays open while a coding agent handles Ctrl+C itself
    - Closing the output early, such as with `fluxerly simulate ... | head`, ends the command quietly

- 8da200f: ### Name the problem when help finds nothing and accept repeated search filters

    - `sendHelp` for a mistyped command, a group name or a hidden command now fails with a `ConfigurationError` about help, with `field` set to `help` instead of `pages`
    - `client.members.search` and `client.members.iterateSearch` accept repeated role IDs, join sources and invite codes, and times before 1970, as Fluxer does

- e9bbdcb: ### Create a project from both `init` menus

    Running `fluxerly init` in a terminal now continues to the example menu after a language is picked. Previously it stopped there with exit code 13 and wrote nothing, unless `--template` or `--example` was passed

    When a new folder is given, the printed next steps start with the `cd` command that enters it

- 8da200f: ### Keep panels and reaction controls in step with users

    - `syncPanel` and `syncPanelEffect` clear the text or embeds that the new panel no longer has. A panel that changed from an embed to plain text used to keep the old embed. After a lost response, a panel that already looks right is no longer edited again because of trimmed text, link previews or Fluxer's own message flags
    - The reaction radio recognizes a user's own un-reaction after their first pick. `isSelfEcho` used to return true for it, so a bot could leave the role in place. A second pick made while the first one is still being processed is also kept, unless its removal was already on the way to Fluxer
    - A reaction action bar takes the user's reaction back when its action fails, so the user can try again. The radio does the same when `canSelect` fails. The error still reaches `onError`
    - One failing entry in a batch of reactions no longer stops the entries after it
    - Panels, radios and action bars remove reactions exactly as the message or event spells them, with or without U+FE0F, and add no second reaction beside one that an earlier version added

- 190861d: ### Check each preflight feature against its own channels

    `preflightGuild` and `preflightGuildEffect` no longer check a feature that names no channels against the channels of other features, which reported permission problems that the feature did not have. Pass `fetchAllChannels: true` to check such a feature in every visible channel

- 8da200f: ### Stop reporting a normal shutdown as a failed command

    Effect bots no longer log an error or call `onError` when they shut down while a handler or command waits for `ask`, `confirm`, `paginate`, a collector or an event. Scheduled tasks and collector callbacks stay quiet as well. Effect tests with an open prompt no longer fail with `UnhandledTestFailuresError` at shutdown

    In both APIs, a handler or command that calls `ask` or `waitFor` after a draining shutdown began now ends quietly too when it passes on the resulting `ClientClosedError`

    Shutdown now interrupts all running handlers at once instead of one after another. A `ClientClosedError` from another client, or one that the bot raises itself, is still reported

- 190861d: ### Reach reactions such as ❤️ and ✌️

    Reaction requests, `reactions.encode` and `reactions.parse` now keep the invisible variation selector U+FE0F. Fluxer stores `"❤️"` with it and `"❤"` without it as two separate reactions, and its app adds the one with it. Since 1008.0.0 the SDK removed the selector, so removing or listing a user's ❤️ reported success and found nothing, and adding ❤️ created a second heart

    Collectors, confirmations, page arrows, `reactions.matches`, `reactions.key` and `reactions.normalizeUnicode` still treat both spellings as the same emoji

    Reactions that a bot added with SDK 1008.0.0 through 1014.0.0 are stored without the selector. To remove or list them, pass the emoji from `message.reactions`, or `reactions.normalizeUnicode("❤️")`. A bot that adds ❤️ again to such a message creates a second reaction next to the old one, so remove the old one first

- 30a2418: ### Send as soon as Fluxer has room again

    Bots that post steadily or in bursts no longer pause for several seconds while Fluxer still accepts requests. Both clients now follow the refills that each response reports, instead of waiting for the whole rate limit to reset. Limits that a `RateLimitCoordinator` server shares between hosts still wait as before. Clients also count requests that are still in flight, so a burst after a quiet period meets fewer HTTP 429 responses

    A `RESOURCE_LOCKED` response means that another change holds the same message or channel. Only that request now waits and retries. Previously every request of the bot paused, for longer each time. Its `rateLimit` observation reports `pause: "bucket"`

    Fluxer can create a thread from a message, or delete a thread, and still answer `RESOURCE_LOCKED`. If the retry is then refused, the error's `outcome` is `unknown` instead of `rejected`. Use `channels.fetch` with the thread's ID to see what happened

- 30a2418: ### Keep status updates, voice states and attachment downloads reliable

    Status updates are now 4,200 milliseconds apart instead of 4,000. Fluxer drops a status that arrives too early without an error, so a bot that changed its status constantly could keep showing an old one

    The voice state cache now receives the event that hides or deletes a channel when `gateway.ignoredEvents` is `"auto"`. Previously people could stay listed in a channel the bot no longer sees.

    Attachment downloads work on self-hosted instances that proxy attachments through the API and use a separate client API address. The bot token goes to that address too, because the instance's own discovery document names it. Every other address is still refused

    ### Print correct retry advice and hide encoded credentials

    Printing a `ConnectionError` with `console.error` no longer says that a permanent failure, such as a wrong instance URL or shard count, is safe to retry. It now agrees with `errors.isRetryable`

    Error text, logs and `fluxerly triage` now hide credentials inside percent-encoded text, such as a webhook URL in the query of a proxy link

- e1cc0cb: ### Match Fluxer's answers in offline tests and the simulator

    A bot could pass its tests and still fail on Fluxer, because the test world accepted requests that Fluxer refuses. `createTestWorld`, `fluxerly simulate` and `fluxerly dev` now follow Fluxer's server rules. Some existing tests will change, and each change points at something Fluxer does

    - Permissions: Creating or editing a channel can no longer grant a permission the bot lacks. A role edit fails when the role keeps such a permission. Without Read Message History, history is empty and older messages are unknown
    - Missing things: Replying to, reacting to, editing or deleting a deleted message returns `UNKNOWN_MESSAGE`. A channel hidden from the bot returns `UNKNOWN_CHANNEL` instead of `MISSING_PERMISSIONS`, and leaves channel lists and events
    - Blocked sends: A timed-out bot gets `COMMUNICATION_DISABLED`, a locked thread `THREAD_LOCKED`, and a forum or category refuses messages. Sending to an archived thread opens it again
    - Threads: The bot can rename, archive and lock its own thread. One message starts one thread, posts belong in forums, and forum tag rules apply
    - Channels: A new channel copies the permissions of its category, text channel names become lowercase with hyphens, and deleting a category moves its channels out of it
    - Edits: Only the supplied fields change, so attachments, the reply target and the creation time survive. With Manage Messages, the bot can hide the embeds of other people's messages
    - Repeats: Sending with the same nonce returns the first message, and pinning a pinned message does nothing
    - Moderation: Banning an unknown account, unbanning someone who is not banned and kicking the owner return Fluxer's errors. Audit entries for deletions and pins name the message, and the audit header takes precedence over a ban reason

    Tests that use `enforcePermissions: false` still skip permission, timeout and lock checks

- 8da200f: ### Match Fluxer's text formatting and form checks

    - `parseFluxerMarkdown` and `resolveMentions` treat `@`, `#`, `-` and `:` as escapable, so `format.escapeMarkdown("#general")` previews as `#general`. A backslash before a backtick now works inside inline code as it does in Fluxer
    - `format.inlineCode` shows text that ends in a backslash, such as `C:\Users\`, and keeps backslashes that stand before a backtick
    - `validateMessageInput` reports a blank embed description, author name, footer text, image URL or image description, which a send refuses

## 1014.0.0

### Major Changes

- ece3efd: ### Send embed colors as decimal strings

    Both clients and Edge webhooks accept decimal strings such as `"2003199"` in plain embeds. Message helpers check the range and send a number. The builder's `.color("123456")` method still reads hexadecimal text

    Code that reads `EmbedInput.color`, including the result of `EmbedBuilder.build()`, must now handle strings as well as numbers when the field is present. Received embed colors remain numeric

    Offline replies now use Fluxer's default color of zero when none is supplied. Panel recovery recognizes that default and numeric equivalents of decimal strings, avoiding redundant edits after an uncertain result

### Patch Changes

- ece3efd: ### Match Fluxer's community list in offline tests

    TestWorld now returns the lowest matching community IDs when a `before` query has more matches than its limit. Both bounds work even after leaving the community used as the cursor. If both are supplied, Fluxer uses `after`

## 1013.0.0

### Major Changes

- 1a17ff2: ### Recognize link previews in received messages

    Both clients now expose `MessageFlags.EmbedsFromLinks` (512). Fluxer sets this bit when it generates previews from links in the message. Removing those links can also remove the previews

    Exhaustive switches or records over `MessageFlag` must handle 512. Check the bit with `(message.flags & MessageFlags.EmbedsFromLinks) !== 0` on a full message. Leave this server-managed bit out of sends and edits

- 8125a9f: ### Run bots on any maintained Node.js LTS line

    The SDK, CLI, starters and downloaded tests support Node.js 22 from 22.22.2, 24 from 24.15.0 and 26 from 26.13.0. Use the latest Node.js 26 patch for new bots. Each LTS line stays supported until end of life. The runtime checks exclude Node.js prereleases, matching the package engine range

    JavaScript and TypeScript starter tests use test cleanup hooks that run on all three lines. Effect starters load only the Effect modules they use

- ea7bd9a: ### Handle rejected SDK operations in batch and panel helpers

    The default bulk, preflight and panel helpers now reject with the original `SdkDefect` when a client operation rejects with one. Previously the helper could turn that rejection into an ordinary error result. Enabling partial results or `continueOnError` cannot hide the rejection

    Handle unexpected rejections at the bot's error boundary. Continue checking returned results for expected failures

### Minor Changes

- 2a02bad: ### Match shared rate-limit grants to their responses

    Both clients echo the optional `requestId` from an immediate coordinator grant in the matching report. A delayed response from another host can no longer reopen a shared bucket while the refill request is still in flight

    Upgrade the coordinator and bot hosts together to use this protection. If a host disappears, the server charges its request and waits for another full refill interval before trying again. Incomplete rate information still requires a full reset

    Shutdown aborts pending reports and gives the coordinator up to the configured timeout to finish cleanup. Reports do not delay ordinary requests

- 1a17ff2: ### Read the token warning setting

    Both clients expose the optional token warning setting on a modified `client.instance.fetchExperiments()` result. Read `result.assignments.tokenSendWarning?.enabled` to distinguish an enabled warning from a disabled or unreported one. The setting controls the Fluxer app's warning and does not filter outgoing bot messages

### Patch Changes

- 2a02bad: ### Keep retry delays and report failed operations accurately

    Both clients honor a compressed gateway rate limit even when the socket fails before the notice finishes decoding. A missing heartbeat acknowledgement triggers recovery at the next deadline. Invalid compressed JSON follows the same bounded recovery path as text. A connection lost before the first ready event no longer counts as an outage

    If the client shuts down during a shared cache lookup, all waiting callers receive the same closed-client failure as a direct read

    A coordinator pause survives the requesting caller's timeout. Unrelated invite codes remain independent until Fluxer identifies a shared bucket. Health and rate-limit coordinator servers reject malformed hostnames containing a NUL character before listening

    Channel batches reject responses for the wrong channel or community

    Edge webhook sends and edits reject unsupported attachments, message references and server-managed flags before dispatch. Edge REST requests reject version prefixes and webhook token paths. OAuth reads reject malformed access tokens and unsupported HTTP header characters before sending a request

    ### Finish test cleanup reliably

    Closing a test bot stops pending setup, and early release or rejection of a held REST response no longer leaves a test waiting on shutdown. Reusing a test world releases closed gateway listeners. Long conversations avoid copying the full request history on each turn

## 1012.0.0

### Major Changes

- 74c5e84: ### Test confirmed replies and permissions

    The testing APIs now count confirmed deliveries in `say()`, `react()` and `turn()`. A rejected send contributes no reply, a successful retry contributes one and an undecodable response stays unconfirmed. Tests that inspect attempts should use `requests()` and the recorded outcome. Check failures separately, including errors received by an application error handler

    Test worlds enforce permissions by default with a non-administrator bot. Set `botPermissions` to the permissions the bot actually needs. Use `world.permissionsFor(persona, channelId)` to check who has access. The `recordedEffects` helper captures results for replay

    Custom implementations of `TestWorld` must provide `enforcePermissions` and `permissionsFor`. Worlds created with `createTestWorld()` already include both

    Member timeouts use the client clock for both setting and checking expiry. Advancing a simulated clock also restores voting when a timeout ends

    ### Check a bot before connecting

    Use `fluxerly doctor --offline --strict` to check a test project without credentials and `fluxerly doctor --launch` to check required settings before connecting. The new `fluxerly audit --json` combines offline setup and permission checks. Adding `--script <file>` runs trusted bot code against the simulator

    The invite checker follows local imports and reports gaps with `--check` and `--json`. Simulation and local preview support working across channels, checking the result of bot actions and exporting regression tests. Projects created with `fluxerly init` include offline simulation and playground scripts

    The starter, small bot, moderation, reaction role, ticket and welcome examples now declare their simulated permissions in `simulateWorld`. Run the example tests with `npm test` and open the local Playground with `npm run playground` in a generated project

- 83532cb: Fluxer no longer returns `POLLS_UNAVAILABLE`. Remove branches for that provider code and the SDK's `pollsUnavailable` error code. The deprecated `GuildFeatures.Polls` flag has no effect. Creating a poll in a community still requires `SendPolls`

    Group direct messages accept zero to 99 other recipients, subject to the instance limit. Both offline transports now create group channels. The `dmChannels` collections on test worlds and their snapshots now contain `WireDmChannel` values. Check the channel type before using fields specific to one-to-one messages

    The simulator's `--export` and `:export` commands now refuse to overwrite existing files. Choose a new output path on each run

- ab0f50b: ### Check role ownership and membership

    Use `roles.fetchMemberCounts(guildId)` with ManageRoles to read member counts by role ID. The everyone role is omitted. Fluxer may return counts up to 30 seconds old

    Custom implementations and test doubles of `Roles` must add `fetchMemberCounts` in both the default and Effect APIs

    Role snapshots now require `managed`. Set it to false in fixtures for ordinary roles. Check `tags?.botId` for ownership. Fluxer controls managed membership and refuses deletion while the bot remains in the community. The new SDK error codes are `managedRoleCannotBeAssigned` and `managedRoleCannotBeDeleted`

    In test worlds, enable `SELF_ASSIGNABLE_ROLES` for editing role sections and `SELF_ASSIGNABLE_ROLES_ENABLED` for picking roles. Members can leave a role after losing the prerequisite. Check the permissions a role grants before offering it to members

    ### Read updated instance and gateway data

    Instance discovery exposes `registration.pendingApprovalMessage`. The current raw registration response requires the nullable `pending_approval_message` field. Older servers can omit the notice

    Treat `READY.favorite_memes` as optional in raw gateway handlers. Subscription focus accepts a list of channel IDs for visiting user sessions. Bots cannot visit communities

    ### Check webhook mentions

    Webhook edits recalculate mentions without notifying anyone. The SDK explicitly selects none by default. Combining `everyone: true` with listed users or roles now fails before an edit is sent, including on Edge. Edge also checks this combination for text sends

### Patch Changes

- dcdee73: Simulation exports now replay custom world setup from the bot module. Reloading a bot in the simulator or local development server also reloads relative ES module imports

    The message cache now drops a stale message after a confirmed missing response without removing a newer observation. Restoring a snapshot also respects community removals and large batches of deletions

## 1011.0.0

### Major Changes

- 0715546: Raw gateway media favorites now require `send_as: "link"`, `kept_until` and `copy_expired`. Fixtures must include the expiry timestamp or null and a boolean indicating whether the stored copy expired
- 76e93c7: Stage channels are available unless a community has `GuildFeatures.StageChannelsDisabled`. The deprecated `GuildFeatures.StageChannels` flag has no effect

    Raw `READY` payloads now require `stage_channels: true` and `stage_channels_everyone: true`, and raw REST `GuildResponse` and `WireGuild` payloads now require `max_stage_video_channel_users`. The testing helpers supply both stage flags and the default stage video limit of 300

    The `shardReady` event and `client.gateway.getReadyInfo()` now report the negotiated version from `READY.version`

    Validation errors now recognize `TOO_MANY_ALLOWED_DOMAINS` for oversized registration and single sign-on domain lists

## 1010.0.0

### Major Changes

- be08ab9: ### Bot Workflows

    - Ask a question with `messages.ask` or the command context’s `ask`. Only a direct reply from the intended person answers it, even when two questions overlap. Use `commands.parseList` to check several arguments at once
    - Preview additions, changes and removals with `guilds.previewSelfAssignableRoles`. After review, `guilds.applySelfAssignableRoles` checks the current menu again before replacing it
    - Read members in bounded batches with `fetchMembersBatchEffect`. Use `createPanelIndex` to route reactions without querying storage for every unrelated message
    - The SDK rejects anonymous one-to-one polls before opening a conversation. Message previews can use the instance's poll limits
    - Draining immediately stops readiness and keeps refused events out of the saved resume position. Final HTTP operation outcomes and recovery times are available to observers and metrics consumers

    ### Testing and Development
    - Simulate votes with `world.vote` and inspect public choices with `world.pollVotes`. Test role menu changes without a live community
    - Simulate starter bots without setup IDs. Use `simulate --strict --json` to check scripted runs and distinguish rejected attempts from delivered messages
    - Generate invites that account for polls and channel permission overrides. The Playground can share a recorded conversation for manual replay and export tests against the actual bot

    ### Breaking Changes
    - Member batch results now include `observedAt` and only classify a user as missing after explicit REST confirmation
      Affected: Consumers of `fetchMembersBatch` and mocks of its result
      Migration: Handle omitted gateway IDs in `unknownIds`, enable `fallbackToRest` for confirmation and include an observation time map in fixtures
    - Observers receive `restOperation` and `newSession` events. Client and testing interfaces add prompt, role preview and simulated poll methods
      Affected: Exhaustive observation handlers and hand-written SDK mocks
      Migration: Handle both new variants and update mocks or use the supplied testing clients
    - Scripted simulations fail on invalid steps and show delivered replies separately from attempted sends
      Affected: Automation that reads simulator output or expects invalid commands to succeed
      Migration: Fix invalid script lines and read structured results with `--json`

- 3b22743: Align the SDK with Fluxer commit `9f5fcfc3a05b`

    - Send polls with messages, replies, webhooks and forum posts. Read visible voters with `messages.fetchPollVoters` and close the bot's own polls with `messages.endPoll`. Listen for single and batched vote additions and removals. Hidden results keep voter and answer IDs absent
    - Configure future anonymous poll visibility with `channels.edit`. Existing polls keep their original visibility
    - Replace role choices with `guilds.setSelfAssignableRoles` and use `members.addSelfRole` and `members.removeSelfRole` for the bot itself
    - Read discovery application pauses, experiment assignments and the legacy passkey relying party ID

    ### Breaking Changes
    - Reply mention preferences now include 5 and 6 for overrides without warnings. Polls add message, event, permission and error variants
      Affected: Exhaustive switches and records over message types, preferences, events, permissions, operations and error codes
      Migration: Handle the new members, including anonymous votes without IDs. Treat 5 like 1 and 6 like 2 when no warning is needed
    - Discovery snapshots add required `discoveryApplicationsPaused`. Raw guild and migration responses add required `self_assignable_role_sections` and `passkey_legacy_rp_id`
      Affected: Custom clients and fixtures constructing SDK or raw responses
      Migration: Add the five new client methods to mocks. Use false for an unpaused instance, an empty array for no sections and the old passkey relying party ID for migration fixtures

## 1009.0.0

### Major Changes

- e8936bc: Align the SDK with Fluxer commit `eaa1cd22808b`:

    - Expose `stageChannelsEveryone` on `GatewayReadyInfo` and `ShardReadyEvent` (reflecting `READY.stage_channels_everyone`, always `false` when `stageChannels` is `false` or omitted)
    - Refresh pinned Fluxer REST and gateway schemas to commit `eaa1cd22808b`, adding `MessageSearchResultsResponse` full `referenced_message` support, `READY.stage_channels_everyone`, `UserPrivateResponse.extensions` and `DomainMigrationDiscoveryResponse` migration fields while removing obsolete `UserSettingsObject` mention-suppression fields

    ### Breaking Changes
    - Required `stageChannelsEveryone: boolean` member added to `GatewayReadyInfo` and `ShardReadyEvent`
      Affected: Custom test fakes or manual fixtures constructing `GatewayReadyInfo` or `ShardReadyEvent`
      Migration: Add `stageChannelsEveryone` to custom fixtures or use the SDK testing helpers
    - Generated `UserSettingsObject` removes `suppress_unprivileged_self_mentions` and `suppress_unprivileged_self_mentions_bypass_user_ids` on `GatewayDispatchPayloads["READY"]["user_settings"]` and `GatewayDispatchPayloads["USER_SETTINGS_UPDATE"]`, and generated `DomainMigrationDiscoveryResponse` adds required `moved_web_origins` and `passkey_migration_rp_id` on `RestRoutes["GET /.well-known/fluxer"]`
      Affected: TypeScript callers typing raw `UserSettingsObject` mention-suppression fields or constructing raw `DomainMigrationDiscoveryResponse` payloads
      Migration: Remove reads of the deleted `UserSettingsObject` fields and include `moved_web_origins` and `passkey_migration_rp_id` in raw `DomainMigrationDiscoveryResponse` fixtures

### Patch Changes

- e8936bc: Update the SDK runtime dependency `ws` from `8.23.1` to `8.23.2` to address two WebSocket denial-of-service vulnerabilities

## 1008.1.0

### Minor Changes

- b44f55c: Harden `/edge`, `/core` tree-shaking, markdown parsing, non-throwing asset helpers, error inspection, audit-log diffs, panels, bulk reads and Effect testing after real-world dogfooding

    ### Edge and Discovery Hardening
    - **Strict edge runtime redirects:** Switch `executeEdgeHttp` to `redirect: "manual"` with explicit 3xx and `opaqueredirect` blocking across `/edge` and `discoverEdgeInstance` so strict Cloudflare `workerd` runtimes never fail on `redirect: "error"`
    - **Raw URL and redirect validation:** Reject backslashes, control characters, bare empty `?` or `#`, and raw or percent-encoded dot-segments before URL normalization across `/edge` and `InstanceResolver`, and restrict `allowedRedirectOrigins` to clean HTTP or HTTPS origins
    - **OAuth and REST flexibility:** Allow refresh and revoke tokens up to 4,096 characters, accept case-insensitive `"Bearer"` and empty or omitted `scope`, add optional `clientAuthMethod: "basic" | "body"` on `createEdgeOAuthClient`, add optional `responseType: "auto" | "json" | "text"` on `createEdgeRestClient`, cap decoded `EdgeGuildSummary.permissions` to unsigned 64-bit values and strictly validate present fields on OAuth identity and current-user decoders

    ### Core, Tree-Shaking and Markdown
    - **Non-throwing asset helpers and hash cap:** Cap asset hashes at 128 characters and add non-throwing `tryAssets` (returning `CoreResult` on `/core` and `/edge`, `Result` on the default entry point and `Effect` on `/effect`) plus `createInstanceTryAssets`
    - **Tree-shaking and zero Node polyfills:** Remove `./dist/errors.js` from `sideEffects`, isolate pure `Permissions` and `TimestampStyles` modules, annotate pure `Object.freeze` exports and switch `masking.ts` to `globalThis.Buffer` so Workers bundlers inject no `node:buffer` polyfill and shrink constant imports by up to 99%
    - **Markdown parser upgrades:** Parse masked HTTPS links (`[label](https://...)`) into `FluxerMarkdownLinkNode` with optional formatted `children` in linear time, and fix `**bold *nested***` delimiter nesting

    ### Errors, Reactions, Audit Logs, Panels, Bulk and Testing
    - **Accurate error inspection:** Narrow `errors.isMissingPermissions` so non-permission HTTP 403 codes (such as `communicationDisabled`, `cannotSendMessagesToUser`, `twoFactorRequired`, unknown provider codes, `AttachmentDownloadError` and `OAuthOperationError`) return false, and populate SDK tag, code, reason, status and `apiCode` in `errors.inspect(Cause.die(sdkError))`
    - **Reaction and audit-log ergonomics:** Widen `ReactionEmojiInput` to accept nullable `MessageReactionEmoji` fields under `exactOptionalPropertyTypes`, handle `{ added?, removed? }` on both `permissions` and `permissions_diff` plus separate `denied` deltas in `auditLogChanges.permissionDiff`, normalize case-insensitive overwrite types with optional `defaultType` fallback in `auditLogChanges.overwriteTarget` and avoid coercing blank overwrite types to role `0`
    - **Resilient panel and bulk helpers:** Add opt-in `continueOnError` (returning `failed` records) to `syncReactions` and `syncReactionsEffect`, and fall back to per-ID channel fetches on non-fatal `channels.fetchAll` failures in `fetchChannelsBatch` and `fetchChannelsBatchEffect` (configurable via `fallbackToIndividual`)
    - **Effect testing ergonomics:** Register `waitForHandled` subscriptions eagerly in `@neontechspace/fluxerly/effect/testing` (with harness cleanup and run-time timeouts) and skip consuming `nextId()` when fixture `overrides.id` is provided

## 1008.0.0

### Major Changes

- 59f3c39: Add seven opt-in subpath entry points (`/core`, `/edge`, `/preflight`, `/panels`, `/bulk`, `/health`, `/otel`), core ergonomics helpers, typed `setup` state, runtime and typecheck performance fixes, upgraded stateful `TestWorld` and Effect testing utilities, `fluxerly dev` and `fluxerly codes` CLI commands and updated bundled examples

    ### New Subpath Entry Points
    - **Universal zero-dependency core (`@neontechspace/fluxerly/core`):** Add a zero-dependency entry point for Node.js, Cloudflare Workers, Convex, Deno, Bun and browsers with Fluxer constants, builders, pure helpers, `calculatePermissions`, `calculatePermissionsForRoles`, `parseFluxerMarkdown`, `resolveMentions`, `renderCard`, `validateMessageInput`, `createPkcePair`, `createOAuthState` and `CoreResult`
    - **Edge Fetch clients (`@neontechspace/fluxerly/edge`):** Re-export `/core` alongside stateless Web-standard Fetch clients (`discoverEdgeInstance`, `createEdgeRestClient`, `createEdgeOAuthClient`, `createEdgeWebhookClient`) returning structured `EdgeResult` values with parsed rate-limit metadata and zero Node.js built-in imports
    - **Capability preflight (`@neontechspace/fluxerly/preflight`):** Add declarative capability manifests, least-privilege installation URLs and permission, hierarchy and self-lockout auditing via `defineCapabilities`, `capabilitiesPermissions`, `capabilitiesInviteUrl`, `evaluatePreflight`, `preflightGuild`, `preflightGuildEffect` and `formatPreflightFix`
    - **Persistent panels and reaction UI (`@neontechspace/fluxerly/panels`):** Add edit-or-replace panel synchronization, idempotent reaction syncing, reaction action bars, exclusive reaction radios and TTL/reference-counted self-echo suppression via `syncPanel`, `syncPanelEffect`, `syncReactions`, `syncReactionsEffect`, `createReactionActionBar`, `createReactionRadio`, `createEchoSuppressor` and `reactionEchoKey`
    - **Bulk reads and lockout-safe overwrites (`@neontechspace/fluxerly/bulk`):** Add budget-bounded gateway member chunking (`fetchMembersBatch`), bulk community channel lookups (`fetchChannelsBatch`, `fetchChannelsBatchEffect`) and self-lockout-safe channel permission deny and restore helpers (`safeDenyChannelPermissions`, `restoreChannelPermissions`)
    - **Production health probes (`@neontechspace/fluxerly/health`):** Add PII-free liveness and readiness evaluation (`evaluateHealth`) and a zero-dependency HTTP probe server (`createHealthProbe`) serving liveness and readiness endpoints on `127.0.0.1` by default
    - **Metrics and OpenTelemetry bridge (`@neontechspace/fluxerly/otel`):** Add zero-dependency `createMetricsObserver` with frozen `snapshot()`, Prometheus text exposition (`toPrometheus()`), live `client.diagnostics()` gauges (`attachDiagnostics`) and duck-typed OpenTelemetry `Meter` binding (`bindMeter`)

    ### Core Ergonomics, Commands, Errors and Caching
    - **Reactions and events:** Add the pure `reactions` helper (`normalizeUnicode` stripping `\ufe0f` variation selectors, `parse`, `key`, `matches`, `encode`), the `onReactionAdd(client, handler, { ignoreSelf })` helper unifying single and batched reaction additions, and `PreviousSnapshots.voiceStateUpdate`
    - **Errors and Effect ergonomics:** Add `errors.inspect` (`ErrorSummary`), `errors.isMissingPermissions`, `errors.isRateLimited`, `errors.reason` and `errors.classifyWrite` (`"retry" | "rejected" | "uncertain"`), plus Effect `notFoundToUndefined` / `ignoreNotFound` combinators, direct `yield*` support for `FluxerlyError` inside `Effect.gen`, Effect `runBot` `Config` token and `layer` options, and typed `setup` state flowing into `events`, `commands` and `teardown` across `defineBot`, `runBot` and `createTestBot`
    - **Client and permission helpers:** Add `client.permissions.calculateForRoles`, `client.permissions.fetchSnapshot` (`AuthoritySnapshot`), standalone `calculatePermissionsForRoles`, `permissionBits.isName` / `isEmptyOverwrite` / `overwriteSatisfies`, `client.users.getOrFetchSelf`, `client.members.getOrFetchSelf`, `client.members.fetchCanManageBoth`, `client.channels.getAllOrFetch`, `client.channels.getChildThreads`, `client.voice.isGuildSynced` and `client.presence.set(input, { force })` payload deduplication
    - **Domain, formatting and builder helpers:** Add `auditLogChanges` (`roleDiff`, `permissionDiff`, `overwriteTarget`), `sortChannels`, `groupChannelsByCategory`, `guildFeatures` (`toggles`, `patch`), `hierarchy.compareDisplay` / `sort` / `isEveryoneRole` / `partitionManageableRoles`, `AllowedMentions.none`, `MessageLimits`, `EmbedLimits`, `format.codeBlock` / `inlineCode` / `duration` / `stripMentions`, `snowflakes.tryCreatedAt` and `MessageBuilder.from` / `clone`
    - **Command routing and guards:** Add `router.dispatch`, `router.entries()`, async and Effect `router.filterHelp`, `guardFeedbackWindowMs`, boolean `aliases: "toggle"`, `commands.parseQuoted(input, { allowUnmatchedQuotes: true })`, rest-argument `{ type: "text", rest: true, allowUnmatchedQuotes: true }`, dynamic thread-aware `guards.channelOnly` (`includeThreads` and resolver functions) and dynamic `guards.requireRoles`
    - **Cache profiles, snapshots and observations:** Add `CacheProfile` (`"minimal" | "balanced" | "full"`), `cache.totalMaxBytes` proportional scaling, privacy-safe `kinds` filtering on `cache.exportSnapshot({ kinds })`, `cache.snapshotStore.kinds` and `createFileCacheSnapshotStore(dir, { kinds })`, `RestObservation` headroom fields (`queuedMs`, `remaining`, `limit`, `resetAfterMs`) and proactive `RateLimitObservation.proactive`

    ### Runtime, Typecheck and Packaging Improvements
    - **Runtime performance:** Switch REST admission to an O(1) head-index queue with an unpaused fast path and collision-free canonical rate-limit keys, add a validate-only gateway dispatch fast path skipping object construction for unsubscribed dispatches, split `GUILD_CREATE` byte accounting without `JSON.stringify`, decode gateway messages in a single pass, keep a persistent `zstd-stream` listener queue compatible with Effect `TestClock`, compute cache byte lengths without intermediate JSON allocations, cache sorted guild role arrays, index `MessageCache.deleteChannel` by channel, accelerate credential masking fast paths and remove `neverthrow` imports from native binding paths
    - **TypeScript and packaging:** Flatten `BotEvents` and `BotCommandsOptions` declarations for faster type checking, preserve `/// <reference lib="esnext.disposable" preserve="true" />` in disposable declaration files, declare `sideEffects: ["./dist/internal/node-version.js", "./dist/internal/effect-error-yield.js", "./dist/errors.js", "./dist/index.js", "./dist/effect.js", "./dist/testing.js", "./dist/effect-testing.js"]` so bundlers preserve Node.js checks and direct `yield*` support for `FluxerlyError` in `Effect.gen` while keeping opt-in subpath entry points tree-shakeable and ship canonical `agents/SKILL.md` in the published npm package

    ### Testing Harness and Stateful `TestWorld`
    - **Stateful `TestWorld`:** Add stateful CRUD routes for roles, channels, overwrites, pins, members, bans and threads, synthetic `auditLogs`, multi-guild seeding (`guilds`, `addGuild`, `getGuild`), `enforcePermissions`, `enforceCapabilities`, `syncGateway`, a default opcode 8 member-chunk responder and frozen `snapshot()` assertions
    - **Harness controls and Effect testing:** Add `fixtures.decoded` and `createModelFixtures`, `bot.turn()`, `rest.hold()`, `waitForHandled()`, deterministic `replay()`, `createDryRunTransport`, Effect-returning responders on `rest.respond`, `rest.respondOnce` and `gateway.onCommand`, and `runTestBot` in `@neontechspace/fluxerly/effect/testing`

    ### CLI and Bundled Examples
    - **New CLI subcommands:** Add `fluxerly dev [entry]` (local hot-reload visual playground and REST cost profiler on `127.0.0.1`) and `fluxerly codes [query]` (offline lookup of SDK error codes, operation reasons and log codes with `--kind` and `--json`)
    - **Updated CLI subcommands:** Add interactive template and example selection to `fluxerly init`, `:clock` and `:reload` commands to `fluxerly simulate`, `--from <file>` least-privilege permission inspection to `fluxerly invite`, and `--target copilot` plus packaged `agents/SKILL.md` syncing to `fluxerly agents`
    - **Bundled examples:** Update the `tickets`, `welcome` and `moderation` bundled examples and tests to use typed `setup` state and the upgraded `TestWorld` harness

    ### Breaking Changes
    - Required interface members added for callers maintaining manual fakes: `Channels` (`getChildThreads`, `getAllOrFetch`), `Members` (`getOrFetchSelf`, `fetchCanManageBoth`), `PermissionHelpers` (`calculateForRoles`, `fetchSnapshot`), `Users` (`getOrFetchSelf`), `Voice` (`isGuildSynced`), `PrefixCommandRouter` (`entries`, `filterHelp`, `dispatch`), `ErrorTools` (`inspect`, `isMissingPermissions`, `isRateLimited`, `reason`, `classifyWrite`), `PreviousSnapshots` (`voiceStateUpdate`), `Fixtures` (`dmChannel`, `overwrite`, `auditLogEntry`, `voiceState`, `stageInstance`, `invite`, `memberChunk`, `attachment`, `reactionAdd`, `decoded`), `GuildFeatureHelpers` (`toggles`, `patch`), `PermissionBitHelpers` (`isName`, `isEmptyOverwrite`, `overwriteSatisfies`), `FormatHelpers` (`codeBlock`, `inlineCode`, `duration`, `stripMentions`), `SnowflakeHelpers` (`tryCreatedAt`), `HierarchyHelpers` (`compareDisplay`, `sort`, `isEveryoneRole`, `partitionManageableRoles`), `TestClient` (`waitForHandled`, `replay`), `TestBot` (`turn`), `TestRest` (`hold`) and `TestWorld` (`guilds`, `threads`, `bans`, `auditLogs`, `syncGateway`, `addGuild`, `getGuild`, `snapshot`, `capabilityViolations`)
      Affected: Custom interface fakes implementing these SDK or testing interfaces manually
      Migration: Add the new methods to custom fakes or switch tests to `createTestClient` and `createTestWorld`
    - Reaction emoji encoding now strips Unicode variation selector `U+FE0F` on outgoing reaction requests and matching
      Affected: Tests asserting raw unnormalized `U+FE0F` strings in captured reaction paths or `TestWorld` reaction state
      Migration: Match normalized Unicode reaction names without `U+FE0F` or use `reactions.matches`

## 1007.0.0

### Major Changes

- 35e46ca: Complete Fluxer parity alignment at commit `303b2e973f`, adding private-call voice signaling, decoded opcode 14 subscription events, atomic member edits, gift lookups, experiment fetches, group DM creation, expanded constants and media-proxy transforms, and updating `ws` from `8.23.0` to `8.23.1`

    ### Breaking Changes
    - `VoiceState.guildId` widens from `string` to `string | null` and `VoiceState.member` widens to `GuildMember | null | undefined` so one voice-state shape covers both community channels and private calls, while `GuildVoiceState` (`guildId: string`) and `CallVoiceState` (`guildId: null`) narrow each case
      Affected: Code that reads `voiceState.guildId` as a non-null `string` on `voiceStateUpdate` or `voice.getState` / `getChannelStates` / `getUserStates`, or assumes `voiceState.member` cannot be `null`
      Migration: Narrow on `state.guildId !== null` for community states, or use `GuildVoiceState` returned by `voice.getGuildStates`, `fetchSelfState`, `fetchUserState`, `stageVoiceStatesSync` and `voiceStateSnapshot`
    - `RawDispatch.s`, `RawDispatchEvent.s` and `UndocumentedRawDispatch.s` widen from `number` to `number | null` to represent sequence-less gateway dispatches such as pre-`READY` `RATE_LIMITED` notices
      Affected: Code that treats `dispatch.s` on `raw` event handlers as `number` without checking for `null`
      Migration: Guard `dispatch.s !== null` before using `dispatch.s` as a sequence number
    - The `client.gateway.updateSubscriptions` method rejects an empty map `{}` inside `memberListChannels` or `stageAudience` locally as an input error, matching Fluxer's server validation
      Affected: Code that passed `memberListChannels: {}` or `stageAudience: {}` to unsubscribe
      Migration: Pass `{ [channelId]: [] }` inside `memberListChannels` or `stageAudience` to unsubscribe from that channel
    - `GuildEmoji` and `GuildSticker` add required `nsfw: boolean` and inherit `id`, `name` and `animated` from `ExpressionBase`, while `ExpressionMetadata` (from `emojis.fetchSource` and `stickers.fetchSource`) now extends `ExpressionBase` instead of `GuildEmoji` and omits `creatorId`
      Affected: Code constructing `GuildEmoji` or `GuildSticker` fixtures without `nsfw`, or reading `creatorId` on `ExpressionMetadata`
      Migration: Supply `nsfw` on `GuildEmoji` and `GuildSticker` fixtures and remove `creatorId` reads on `ExpressionMetadata`
    - `ChannelType` adds `DM: 1` and `GroupDM: 3`, while `GuildChannelBase.type` narrows to `GuildChannelType | "unknown"`
      Affected: Code assigning `(typeof ChannelType)[keyof typeof ChannelType]` directly to a community channel type without narrowing out `DM` and `GroupDM`
      Migration: Use `GuildChannelType` for community channel types and `ChannelType.DM` / `ChannelType.GroupDM` for private conversations
    - The `api-errors.ts` module removes three obsolete entries absent from Fluxer's server constants: `APPLICATION_NOT_OWNED` (`applicationNotOwned`), `ATTACHMENT_FIELDS_REQUIRED` and validation-only `CANNOT_SEND_EMPTY_MESSAGE` (top-level API code `CANNOT_SEND_EMPTY_MESSAGE` / `emptyMessage` stays)
      Affected: Code matching `apiCode === "applicationNotOwned"` or switching exhaustively on `ApiErrorCode`, `ApiProviderCode` or `ValidationErrorCode`
      Migration: Remove branches for `applicationNotOwned`, `APPLICATION_NOT_OWNED`, `ATTACHMENT_FIELDS_REQUIRED` and validation-level `CANNOT_SEND_EMPTY_MESSAGE`
    - Required interface members, union additions and expanded snapshots for callers implementing fakes or switching exhaustively: `Client.gifts` (`Gifts.fetch`), `DirectMessages.openGroup`, `GatewayCommands.getReadyInfo` / `getSessionId`, `Instance.fetchExperiments`, `Members.edit`, `Users.checkTag`, `Voice.leaveCall` / `disconnectAll`, `Operation` / `VoiceOperation` / `EventName` union additions (`guildSync`, `guildMemberListUpdate`, `threadMemberListUpdate`, `stageAudienceListUpdate`, `shardReady`, `rateLimited`), `ThreadMembersUpdate.added` element type `ThreadMemberAddition`, required `BotApplication.verifyKey` and `BotApplication.owner` (`User`), and `Users.fetchSelf` / `OAuthClient.fetchUser` returning `SelfUser` (`OAuthUser`)
      Affected: Custom interface fakes, test fixtures constructing `BotApplication` or `ThreadMembersUpdate` without the new required fields, and exhaustive switches over `Operation`, `VoiceOperation` or `EventName`
      Migration: Add the new methods to custom fakes (or use `createTestClient`), supply the new required fields in fixtures and handle the new union members

    ### New Features and Parity Improvements
    - **Permissions and stage channels:** Add `Permissions.ModerateStage` (`1n << 55n`) with its `"Moderate stage"` label and non-stage channel masking in `permissions.calculate`, update stage and voice moderation permission hints, and scope channel webhook permission hints to channel level
    - **Voice signaling and private calls:** Support private-call voice signaling (`guildId: null` on shard 0), `voice.leaveCall`, `voice.disconnectAll`, opcode 4 fields (`viewerStreamKeys`, paired `latitude`/`longitude`, `isMobile`, `p2p`), `gateway.e2eeCapable` for receiving `VoiceServerUpdate.e2eeKey` and private-call entries (`dm:connectionId`) in `cache.voiceStates` (signaling and state only, with no LiveKit audio transport)
    - **Gateway subscriptions, readiness and rate limits:** Decode all four opcode 14 subscription reply events (`guildSync` with cache refresh and invalidation, `guildMemberListUpdate`, `threadMemberListUpdate`, `stageAudienceListUpdate`) across all 12 subscription fields (`syncNonce`, `memberListOps`), expose `GUILD_CREATE` snapshot collections (`channels`, `roles`, `emojis`, `stickers`, `threads`, `members`) and `THREAD_MEMBERS_UPDATE` member presence, add `shardReady` (with `READY.private_channels` DM cache seeding), synchronous `gateway.getReadyInfo` / `getSessionId` and `rateLimited` (including waiting `retry_after` on sequence-less pre-`READY` `RATE_LIMITED` dispatches before close `4008`), export `GatewayOpcode`, `GatewayCloseCode`, `IdentifyFlags` and `MemberListOps`, and add `PresenceInput` `afk`/`mobile` plus `GatewayOptions` Identify properties (`e2eeCapable`, `mobile`, `latitude`/`longitude`)
    - **REST operations, constants and media transforms:** Add `client.gifts.fetch` (`GiftDurationTypes`), atomic `client.members.edit`, `client.directMessages.openGroup` (`editGroup` `nsfw`, `close`/`removeRecipient` `silent` and `deleteMessages`), `channels.edit` `parentId`, `channels.delete` and `guilds.leave` `deleteMessages`, `client.users.checkTag`, full `users.fetchProfile` (mutuals, `guildMember`, connections), `SelfUser` / `OAuthUser` (stripped to public `User` fields in `cache.users`), `client.instance.fetchExperiments` (ETag and HTTP 304), `instance.fetchBadges` `version`, expanded `instance.resolve` discovery metadata, expanded `application.fetch`, `WebhookClient.send` (`tts`, `wait: false`), `threads.search` (`slop`, `documentsIndexed`), `memberIdsPreview`, `Message.call`, reaction `sessionId`, attachment download and stream transform options (`width`, `height`, `format`, `quality`, `animated`, `download`, `effort`) with multi-segment filename support, expanded `assets` (`directMessageIcon`, `webhookAvatar`, `profileBadge`, `displayMemberBanner`, `AssetQualities`, `quality`, `download`), `Guild` image dimensions, `GuildFeatures`, `MessageAttachmentFlags`, `EmbedMediaFlags`, `MessageEmbedTypes`, `MessageReferenceTypes`, `ThreadMemberFlags`, `ForumTagSettings`, `ConnectionTypes`, `ConnectionVisibilityFlags`, `UserPremiumTypes`, `UserAuthenticatorTypes` and refreshed Fluxer `303b2e973f` error mappings and REST/gateway schemas
    - **Dependencies:** Update `ws` from `8.23.0` to `8.23.1`

## 1006.0.0

### Major Changes

- 6092fa8: Align the SDK with Fluxer commit `b975baa542fe`. Breaking changes, each with the code it affects and how to migrate:

    - `GatewayDispatchPayloads["STAGE_AUDIENCE_LIST_UPDATE"]` updates `StageAudienceListItemObject` to replace `voice_state` and `member` with `user_id`, `connection_id`, `suppress`, optional `request_to_speak_timestamp`, optional `moderator`, a typed partial `user` object, optional `nick` and optional `avatar`, matching Fluxer's redesigned stage audience payload
      Affected: Code that reads `item.voice_state` or `item.member` on raw `STAGE_AUDIENCE_LIST_UPDATE` dispatches, or constructs typed `STAGE_AUDIENCE_LIST_UPDATE` fixtures with the old fields
      Migration: Read `user_id`, `connection_id`, `suppress`, `request_to_speak_timestamp`, `moderator`, `user`, `nick` and `avatar` directly on each item and update fixtures to the new shape
    - `GatewayDispatchPayloads["STAGE_AUDIENCE_LIST_UPDATE"]` updates `StageAudienceListOperationObject` to `SYNC`-only operations, making `range` and `items` required and removing `index` and `item`
      Affected: Code that reads `op.index` or `op.item` on raw `STAGE_AUDIENCE_LIST_UPDATE` dispatches, or constructs typed fixtures omitting `range` or `items`
      Migration: Handle `SYNC` ranges via `op.range` and `op.items` and remove branches for `INSERT`, `UPDATE`, `DELETE`, `index` and `item`
    - Pin Fluxer upstream to commit `b975baa542feffd84049b2ee8e4766254aab79f5`, keep client opcode `5` blocked locally after Fluxer removed `VoiceServerPing` from its gateway opcode table and refresh stage count, stage voice-state and `MessageType.StageRaiseHand` documentation

## 1005.0.1

### Patch Changes

- fc86414: Support `gateway: { compress: "zstd-stream" }` in `createTestClient` and `createTestBot` in-memory gateway sessions, including compressed dispatches, client commands, `idle()` settlement, reconnects and resumes with fresh per-connection streams, and stream cleanup on shutdown

## 1005.0.0

### Major Changes

- c7528ca: Add Fluxer Stage Channels and drift parity, unified test worlds and the offline `fluxerly simulate` REPL, multi-host REST rate-limit coordination, L2 cache snapshots, supervisor IPC and rolling restarts, bidirectional `zstd-stream` gateway compression, singleflight `getOrFetch` reads and expanded CLI tooling

    ### Breaking Interface Changes
    - Add required client, resource and gateway members that custom implementations or test fakes must supply: `Client.stages`, `Guilds.getOrFetch`, `Channels.getOrFetch`, `Members.getOrFetch`, `Roles.getAllOrFetch`, `Users.getOrFetch`, `DirectMessages.getOrFetch`, `Messages.getOrFetch`, `Webhooks.fetchCredentials`, `Voice` signaling and state methods (`joinAndWait`, `getRegions`, `getState`, `getGuildStates`, `getChannelStates`, `getUserStates`, `fetchSelfState`, `fetchUserState`, `updateSelfState`, `updateUserState`) and `GatewayCommands` (`requestForumUnreads`, `updateSubscriptions`)
    - Add required cache, OAuth2, supervisor, guard and error-helper members: `ClientCache.exportSnapshot`, `ClientCache.importSnapshot`, `OAuthClient` (`fetchUser`, `fetchGuild`, `fetchGuildRoles`, `call`), `Supervisor` (`broadcast`, `requestForGuild`, `restartChild`, `rollingRestart`), `SupervisorChildContext.ipc`, `Guards` (`all`, `any`, `not`, `channelOnly`) and `ErrorTools` (`requiredPermissions`, `status`)
    - Add required diagnostics, model and testing members: `ClientDiagnostics.events.queuedEvents`, `ClientDiagnostics.events.queuedBytes`, `ResolvedInstance.limits`, `ResolvedInstance.version`, `VoiceState.requestToSpeakTimestamp`, `VoiceServerUpdate.room`, `VoiceServerUpdate.shard`, `TestClient.gateway`, `TestClient.world`, `TestBot.react`, `TestRest.respondOnce` and `TestRequestFile.bytes` / `text`
    - Add `GuildStageChannel` (`ChannelType.Stage`) to the `GuildChannel` union, requiring exhaustive switches on `channel.type` to handle stage channels
    - Update `messages.iterateSearch` query typing to reject manual `cursor` values alongside `limit` and `page`, matching automatic cursor pagination

    ### Fluxer Parity and Stage Channels
    - Pin Fluxer upstream to commit `99c155e35dae71810de02e044bc0975c861f3af0` with regenerated REST routes, gateway dispatch schemas and contract fixtures
    - Add `client.stages` (`create`, `fetch`, `edit`, `delete`), `ChannelType.Stage`, `GuildStageChannel`, `StageChannelCreate`, `StagePrivacyLevel`, `Permissions.RequestToSpeak`, channel-type permission masking, `AuditLogActions` 83 through 85, `MessageType` 27 through 31 and `MessageFlags.StageEndedAutomatically`
    - Add six stage gateway events (`stageInstanceCreate`, `stageInstanceUpdate`, `stageInstanceDelete`, `stageCountsUpdate`, `stageVoiceStatesSync`, `voiceJoinQueued`), stage voice REST helpers (`client.voice.fetchSelfState`, `fetchUserState`, `updateSelfState`, `updateUserState`), optional stage fields (`ChannelMemberCount.listenerCount`, `Guild.maxStageVideoChannelUsers`, `GuildCreate.stageInstances`, `GuildCreate.stageCounts`) and `"stageInstance"` / `"voiceState"` on `NotFoundResource`
    - Add engine-agnostic `client.voice.joinAndWait`, opt-in `cache.voiceStates` (`getState`, `getGuildStates`, `getChannelStates`, `getUserStates`), `READY.rtc_regions` (`client.voice.getRegions`) and optional `GuildVoiceChannel.rtcP2p`
    - Add bidirectional gateway `zstd-stream` compression (`gateway.compress: "zstd-stream"`), Opcode 28 `client.gateway.requestForumUnreads` / `forumUnreads` and Opcode 14 `client.gateway.updateSubscriptions` with `GuildSubscriptionInput` support including `stageAudience` and `stageWatch`
    - Add `UserFlags`, `GuildDisabledOperations` with optional `Guild.disabledOperations`, search cursor pagination past page 400, `ResolvedInstance.limits` and `ResolvedInstance.version`, `OAuthClient.fetchUser` / `fetchGuild` / `fetchGuildRoles` / `call` (`OAuthRestRoutes`), `OAuthAuthorizationInput.prompt`, and best-effort multipart upload abort cleanup on failure

    ### Testing, Simulator and CLI
    - Add browser-safe `createTestWorld(options?)`, `rest.respondOnce`, `gateway.onCommand`, `bot.react`, persona-aware `bot.say({ persona })` and `TestRequestFile.bytes()` / `text()` in `@neontechspace/fluxerly/testing` and `@neontechspace/fluxerly/effect/testing`
    - Add `fluxerly simulate [entry]` for offline terminal bot simulation with personas, fault injection and `:export [file]` to emit runnable `node:test` suites
    - Add `fluxerly init [dir] --example <name>` (six runnable examples), `fluxerly agents --dir --check --target`, monorepo-aware `fluxerly doctor` and opt-in read-only `fluxerly verify`

    ### Runtime Ergonomics, Caching, Multi-Host Scaling and Effect 4 Parity
    - Add per-client singleflight `getOrFetch` / `getAllOrFetch` reads on cached namespaces, deduplicated `guards.canManage`, `guards.all` / `any` / `not` / `channelOnly`, inline command-group `guard` and `cooldown`, router-level `cooldownStore` and case-insensitive duration parsing (`10M`, `1H30M`, `7D`)
    - Add `errors.requiredPermissions()`, `errors.status()`, `runBot` post-shutdown `teardown`, `parseWebhookUrl`, `createWebhookClient.fromUrl`, `webhooks.fetchCredentials`, `WebhookClient` / `OAuthClient` `transport` and `observe`, and attachment `refreshOnExpiry`
    - Add `client.subscribe(event, { includeContext: true })`, `HandlerOptions.hungHandlerMs` (`events.handlerHung`), `diagnostics().events.queuedEvents` / `queuedBytes`, and OpenTelemetry error span status
    - Add multi-host REST `RateLimitCoordinator` with zero-dependency HTTP sidecar server and fail-open client (`createRateLimitCoordinatorServer`, `createHttpRateLimitCoordinator`) and conflict-fenced L2 `CacheSnapshotStore` (`createFileCacheSnapshotStore`, `cache.exportSnapshot`, `cache.importSnapshot`, `serializeCacheSnapshot`, `deserializeCacheSnapshot`)
    - Add supervisor typed JSON IPC (`broadcast`, `requestForGuild`, `ipc.handle`, `SupervisorIpcError`), `restartChild`, `rollingRestart` and stale-diagnostics `watchdogMs`
    - Add Effect 4 `FluxerClient.layer` / `layerConfig` `shutdownDrainMs`, Effect-native `EffectSessionStore` and `EffectIdentifyCoordinator`, `TestBotOptions` on `@neontechspace/fluxerly/effect/testing`, and `Redacted.Redacted<string>` credential support on `createClient`, `createWebhookClient`, `oauth.create` and `supervisor`

## 1004.0.0

### Major Changes

- 186ebdd: Align the SDK with Fluxer commit 75781bf9. Breaking changes, each with the code it affects and how to migrate:

    - `OAuthAuthorization["application"]` removes `flags` because Fluxer removed `application.flags` from `GET /oauth2/@me` and now populates `icon` and `description` from the application's bot profile
      Affected: Code that reads `authorization.application.flags` or constructs `OAuthAuthorization` fixtures with `flags`
      Migration: Remove reads and fixture fields for `application.flags`
    - `OAuthIdentity` makes `avatarColor`, `isBot` and `isSystem` required (`avatarColor: number | null`, `isBot: boolean`, `isSystem: boolean`), and OAuth response decoding now requires `avatar_color`, `bot` and `system` from `GET /oauth2/userinfo` and `GET /oauth2/@me`
      Affected: Code or test fixtures constructing `OAuthIdentity` values or mock OAuth responses without `avatar_color`, `bot` or `system`
      Migration: Include `avatarColor`, `isBot` and `isSystem` on fixtures and `avatar_color`, `bot` and `system` in mock responses
    - The `presenceUpdateBulk` event, `PresenceUpdateBulk` type and `GatewayDispatchPayloads["PRESENCE_UPDATE_BULK"]` are removed because Fluxer removed `PRESENCE_UPDATE_BULK` from its gateway and documentation
      Affected: Code that subscribes to `presenceUpdateBulk`, imports `PresenceUpdateBulk` or narrows raw dispatches on `PRESENCE_UPDATE_BULK`
      Migration: Subscribe to `presenceUpdate` instead and remove `PresenceUpdateBulk` imports and handlers
    - `GatewayDispatchPayloads` and `RawDispatchEvent` add `"OPERATOR_PASS_UPDATE"` and make `GatewayDispatchPayloads["GUILD_MEMBER_LIST_UPDATE"]["channel_id"]` required (`string` instead of `string | undefined`) to match Fluxer's updated gateway documentation
      Affected: Exhaustive `switch` statements over documented `raw` dispatch types and typed fixtures constructing `GUILD_MEMBER_LIST_UPDATE` payloads without `channel_id`
      Migration: Handle `"OPERATOR_PASS_UPDATE"` (or a default branch) in exhaustive raw dispatch switches and supply `channel_id` in typed `GUILD_MEMBER_LIST_UPDATE` fixtures
    - `RestRoutes["POST /channels/{channel_id}/typing"]` widens its response type from `undefined` to `TypingCooldownResponse | undefined` to match Fluxer's controller and OpenAPI description
      Affected: Code calling `POST /channels/{channel_id}/typing` through `client.rest.call` that assigns `response.body` to `undefined` without narrowing
      Migration: Narrow `response.body` when calling `POST /channels/{channel_id}/typing` through `client.rest.call`
    - Non-breaking parity updates, which need no change: Optional embed fields (`url`, `author.url`, `author.iconUrl`, `footer.iconUrl`, `image.description`, `thumbnail.description`) and webhook message overrides (`username`, `avatarUrl`) now accept exact `""` and send it as given to match Fluxer's `omitEmptyString` preprocessing while still rejecting whitespace-only strings and `timestamp: ""` on non-webhook-edit routes, gateway close code `4003` before `READY` or `RESUMED` now retries cleanly while preserving Resume state instead of failing the shard permanently while post-readiness `4003` closes remain fatal, and generated REST route types, documented `GUILD_HEALTH_UPDATE` and `READY.geoip_country_code` raw payload types and opcode 12 voice refusal documentation match Fluxer commit `75781bf9`

- d1b368c: Public interface additions and type refinements for callers implementing or faking SDK interfaces, each with the code it affects and how to migrate:

    - `Client` (both default and Effect APIs) adds required `voice: Voice` and `onMany(events, handler, options?)`, aligns Effect `client.on` with Effect `client.onMany` and default `client.on` by placing `const K extends EventName` as the first type parameter, and adds independent `partitionReady` type parameters (`E3 = E2, R3 = R2`) alongside Effect `EventHandlerOptions<E = never, R = never, T = unknown, ReadyError = E, ReadyServices = R>`
      Affected: Code that implements or fakes the `Client` interface, or passes explicit type arguments to Effect `client.on` or `client.onMany` (such as `client.on<E, R>(...)`)
      Migration: Implement `voice` and `onMany` on custom `Client` fakes (or use `createTestClient` from `@neontechspace/fluxerly/testing` or `@neontechspace/fluxerly/effect/testing`), and pass the event name or event name union first when supplying explicit type arguments to Effect `client.on` or `client.onMany` (or omit explicit type arguments to rely on inference)
    - `CurrentBotApplication` adds required `fetchPublic(applicationId, options?)`, and `BotApplicationOperation` adds `"application.fetchPublic"`
      Affected: Code that implements or fakes `CurrentBotApplication`, or switches exhaustively over `BotApplicationOperation`
      Migration: Implement `fetchPublic` on custom `CurrentBotApplication` fakes and handle `"application.fetchPublic"` in `BotApplicationOperation` switches
    - `GatewayCommands` adds required `fetchBot(options?)`
      Affected: Code that implements or fakes `GatewayCommands`
      Migration: Implement `fetchBot` on custom `GatewayCommands` fakes
    - `Messages` adds required `confirm(channelId, input, options)`, and `PrefixCommandContext` (shared name in both default and Effect entry points) adds required `confirm(input, options?)`
      Affected: Code that implements or fakes `Messages` or constructs command context objects directly
      Migration: Implement `confirm` on custom `Messages` fakes and command context fixtures
    - `OAuthClient` adds required `request(accessToken, input, options?)`, `oauth` adds `createState()`, and `OAuthOperation` adds `"oauth.request"`
      Affected: Code that implements or fakes `OAuthClient` or switches exhaustively over `OAuthOperation`
      Migration: Implement `request` on custom `OAuthClient` fakes and handle `"oauth.request"` in `OAuthOperation` switches
    - `Roles` adds required `fetchCanManage(role, options?)`, and `GuildOperation` adds `"roles.fetchCanManage"`
      Affected: Code that implements or fakes `Roles` or switches exhaustively over `GuildOperation`
      Migration: Implement `fetchCanManage` on custom `Roles` fakes and handle `"roles.fetchCanManage"` in `GuildOperation` switches
    - `ScheduledTask` in the default API adds required `[Symbol.dispose]()` (`Disposable`)
      Affected: Code that implements or fakes `ScheduledTask`
      Migration: Add `[Symbol.dispose]()` delegating to `close()` on custom `ScheduledTask` fakes
    - `Guards` adds required `requireBotPermissions`, `requireRoles`, `guildOwnerOnly` and `canManage`, adds optional `options?: GuardCacheOptions` to `requirePermissions(names, options?)`, removes the `<M>` type parameter from `guildOnly`, `dmOnly`, `ownerOnly` and `requirePermissions`, returns `BuiltInCommandGuard` from all pre-parse built-in factories (`BuiltInCommandGuard<Narrow>` in the default API and `BuiltInCommandGuard<E, R, Narrow>` in the Effect API, with community guards narrowing `context.message.guildId` to `string`), and returns `CanManageGuard<K>` from `canManage`
      Affected: Code that implements or fakes `Guards`, passes an explicit `<M>` type argument to `guards.guildOnly`, `guards.dmOnly`, `guards.ownerOnly` or `guards.requirePermissions`, assigns a built-in guard to a custom invariant signature incompatible with `BuiltInCommandGuard` or `CanManageGuard`, or passes `guards.requirePermissions` where a single-argument function signature is required
      Migration: Implement the four new guard factories and optional `GuardCacheOptions` parameter on custom `Guards` fakes, remove explicit `<M>` type arguments from built-in guard factory calls, type pre-parse guard variables with `PrefixCommandGuard` or `BuiltInCommandGuard` (`BuiltInCommandGuard<E, R, Narrow>` in `@neontechspace/fluxerly/effect`), and type post-parse hierarchy guard variables with `CanManageGuard` or `PrefixCommandAfterParseGuard`
    - `CommandArgumentMetadata["default"]` widens from `number | undefined` to `unknown`
      Affected: Code that reads `metadata.default` as `number | undefined` without narrowing
      Migration: Narrow `metadata.default` by `metadata.type` or a runtime check before treating it as a specific type
    - `EmbedInput`, `EmbedAuthorInput`, `EmbedFooterInput` and `EmbedMediaInput` forbid server-only read fields at compile time (such as `type`, `provider`, `proxyIconUrl`, `proxyUrl` and `flags`) so received `Embed`, `EmbedAuthor`, `EmbedFooter` and `EmbedMedia` objects cannot be passed directly to message sends or edits
      Affected: Code that passed a received `Embed` or nested received author, footer or media object directly in `embeds` or spread it into an `EmbedInput` object
      Migration: Copy and edit received embeds with `EmbedBuilder.from(embed)`, or pass received nested objects to `EmbedBuilder.author`, `footer`, `image` and `thumbnail`
    - `AttachmentReference` forbids `explicitMedia`, `duration` and `waveform` at compile time (`?: never`) alongside the other upload-only attachment fields, matching runtime message-edit validation
      Affected: Code that passed or spread upload-only or received `Attachment` properties (`explicitMedia`, `duration` or `waveform`) inside `EditMessageInput.attachments` references
      Migration: Pass only `{ id, title?, description? }` in `AttachmentReference` entries when keeping existing attachments during `messages.edit`
    - `CustomStatusEmoji` enforces mutual exclusion between `id` and `name` (`readonly name?: never` on the `id` variant and `readonly id?: never` on the `name` variant)
      Affected: Code that passed `{ id, name }` or a received `GuildEmoji` object directly as `CustomStatusInput.emoji`
      Migration: Pass either `{ id: emoji.id }` for a custom emoji or `{ name }` for a Unicode emoji
    - `InstanceBadgeQuery` enforces mutual exclusion between `InstanceBadgeLookup` (`after?: never`, `limit?: never`) and `InstanceBadgePageQuery` (`ids?: never`)
      Affected: Code that combined `ids` with `after` or `limit` in `client.instance.fetchBadges(query)`
      Migration: Pass either `{ ids }` to look up specific badges or `{ after?, limit? }` to page through all instance badges
    - `WebhookMessageInput` forbids `threadName` and `appliedTagIds` (`?: never`) on its forward variant, matching runtime webhook validation
      Affected: Code that passed `threadName` or `appliedTagIds` alongside a `WebhookForwardReference`
      Migration: Omit `threadName` and `appliedTagIds` when forwarding a message through a webhook, or send a new forum post without `messageReference`
    - `WebhookClientOptions` enforces mutual exclusion between plain `{ id, token }` (`revealToken?: never`) and `WebhookCredentials` (`token?: never`), matching runtime webhook client validation
      Affected: Code that passed both `token` and `revealToken` (such as spreading `WebhookCredentials` alongside `token`) to `createWebhookClient`
      Migration: Pass either `{ id, token }` or `WebhookCredentials` to `createWebhookClient`, never both
    - `ReplyInput` forbids `messageReference` (`messageReference?: never`), `Messages.iterateSearch` forbids `limit` and `page` (`limit?: never`, `page?: never`) on its `filters` parameter, and `Members.iterateSearch` forbids `limit` (`limit?: never`) on its `filters` parameter, matching runtime validation
      Affected: Code that passed a `MessageInput` variable directly to `messages.reply`, a `MessageSearchQuery` variable directly to `messages.iterateSearch`, or a `MemberSearchQuery` variable directly to `members.iterateSearch`
      Migration: Type reply payloads with `ReplyInput` without `messageReference`, and omit `limit` and `page` from search traversal filters (passing paging limits through `limits.pageSize` instead)
    - `ErrorTools["match"]` changes its generic signature from `<E, R>` to `<E, H extends ErrorMatchHandlers<E, unknown>>`, inferring the union of handler return types directly from `H`, returning a non-undefined result when `_` is supplied and rejecting excess handler keys outside `E`'s `_tag` values
      Affected: Code that implements or fakes `ErrorTools`, passes explicit type arguments to `errors.match<E, R>(...)`, or passes handler keys that do not match any `_tag` in `E`
      Migration: Update custom `ErrorTools` fakes to the `<E, H>` overloads, remove explicit `<E, R>` type arguments from `errors.match` calls to rely on return-type inference, and remove unrecognized handler keys
    - `PrefixCommandRouter` declares contravariant `in M` with a type-only `__message` variance marker in both default and Effect entry points, and in `@neontechspace/fluxerly/effect` also declares covariant `out R` with a type-only `__services` variance marker so routers requiring services cannot silently assign to `PrefixCommandRouter<never>`, adds `AP` on `register` for heterogeneous `afterParse` arrays, and `BotCommandsOptions` rejects malformed function values on `commands.commands` through `{ readonly [Symbol.hasInstance]?: never }`
      Affected: Code that widened a narrowed-message `PrefixCommandRouter<M>` to a broader message type, reassigned a service-requiring Effect `PrefixCommandRouter` into a variable inferred as `PrefixCommandRouter<never>`, passed explicit type arguments to `PrefixCommandRouter.register` or `BotCommandsOptions`, or passed a void or non-router function as `commands.commands`
      Migration: Keep narrowed-message routers typed to their compatible message shape, chain `.register(...)` calls or annotate Effect router variables with the required service union (or `PrefixCommandRouter<unknown>` for service-agnostic helpers like `help`), and return the registered router from `commands.commands` callbacks
    - `PrefixCommandRouter.attach` passes the router's message type `M` to `EventHandlerOptions` in both entry points (`EventHandlerOptions<M>` in default and `EventHandlerOptions<E, R2, M, E2, R3>` in Effect) so `options.partition` receives typed messages and Effect `attach` supports distinct `onError` and `partitionReady` error and service types
      Affected: Code that implements or fakes `PrefixCommandRouter` with an untyped `EventHandlerOptions` signature on `attach`
      Migration: Type `attach`'s `options` parameter with `EventHandlerOptions<M>` (default) or `EventHandlerOptions<E, R2, M, E2, R3>` (Effect) on custom `PrefixCommandRouter` fakes
    - `SupervisorChildContext<M>` and `SupervisorChildOptions` parameterize `supervisor.child.run` over `clientOptions.messageFields` in both entry points, while the Effect entry point separates `clientOptions.onError` failures (`OptionsError`) and services (`OptionsServices`) from `configure` failures (`E`) and services (`R`) and widens `configure` to `Effect.Effect<unknown, E, R | Scope.Scope>`
      Affected: Code that implements or fakes `SupervisorTools`, relies on Effect `clientOptions.onError` failures appearing in `supervisor.child.run`'s error channel, or passes a custom `SupervisorChildOptions` type signature with incompatible generic parameters
      Migration: Update custom `SupervisorTools` fakes to match the generic `child.run` signature, pass `clientOptions.messageFields` directly without casting, handle `onError` failures inside the hook rather than expecting them from `child.run`, and return subscription Effects such as `client.on(...)` directly from Effect `configure`
    - `EventMap`, `EventName` and `EventInvocation` add `"threadMemberUpdate"`, `"voiceServerUpdate"` and `"voiceSignal"`, `Operation` adds `GatewayOperation`, `VoiceOperation`, `"onMany"` and `"confirm"`, `Extract<DefectReason, { kind: "Failure" }>["failure"]` adds `ApplicationError`, `GatewayOperationError`, `GatewaySendError`, `RestRequestError` and `VoiceError`, `ConfigurationError["field"]` adds `"confirmOptions"`, `"approveEmoji"`, `"cancelEmoji"`, `"includeRemovals"`, `"embed"` and `"tts"`, and `NotFoundResource` adds `"ban"`
      Affected: Exhaustive `switch` statements or mapped records over `EventName`, `EventInvocation`, `Operation`, `DefectReason`, `ConfigurationError["field"]` or `NotFoundResource`
      Migration: Handle `"threadMemberUpdate"`, `"voiceServerUpdate"` and `"voiceSignal"` in exhaustive event switches, `GatewayOperation`, `VoiceOperation`, `"onMany"` and `"confirm"` in exhaustive operation switches, `ApplicationError`, `GatewayOperationError`, `GatewaySendError`, `RestRequestError` and `VoiceError` in exhaustive defect switches, the new `ConfigurationError["field"]` literals in exhaustive field switches, and `"ban"` in exhaustive `NotFoundResource` switches
    - `PermissionBitHelpers` adds required `overwrite(input)`, and `HelperError["operation"]` adds `"permissionBits.overwrite"` and `"format.escapeMarkdown"`
      Affected: Code that implements or fakes `PermissionBitHelpers` or switches exhaustively over `HelperError["operation"]`
      Migration: Implement `overwrite` on custom `PermissionBitHelpers` fakes and handle `"permissionBits.overwrite"` and `"format.escapeMarkdown"` in exhaustive `HelperError` switches
    - `Fixtures` (both `@neontechspace/fluxerly/testing` and `@neontechspace/fluxerly/effect/testing`) adds required `voiceServerUpdate(overrides?)` and `voiceSignal(overrides?)`
      Affected: Code that implements or fakes the `Fixtures` interface
      Migration: Implement `voiceServerUpdate` and `voiceSignal` on custom `Fixtures` fakes, or use the fixtures returned by `createTestClient` or `createTestBot`
    - The `format.escapeMarkdown` helper validates its input and throws `HelperError` when passed a non-string value
      Affected: Code that passed non-string values to `format.escapeMarkdown`
      Migration: Pass a string to `format.escapeMarkdown`

### Minor Changes

- d1b368c: Add typed gateway voice signaling, multi-event ordered queues, new Fluxer API helpers, command/builder/collector upgrades and expanded CLI options:

    - Gateway voice signaling: Add engine-agnostic `client.voice` (`join`, `leave`, `updateState`) sending opcode 4 on each community's owning shard across default and Effect APIs, decode typed `voiceServerUpdate` and `voiceSignal` events while keeping `gateway.ignoredEvents: "auto"` active, mask voice tokens, `e2eeKey` and ICE credentials in logs and error reports, export `VoiceError`, and add voice fixtures to both testing entry points
    - Multi-event ordered queues: Add `client.onMany(events, handler, { partition })` to feed multiple event types into one shared bounded per-key ordered queue with atomic subscription closure and automatic gateway ignore tracking
    - New Fluxer operations and helpers: Emit typed `threadMemberUpdate` from `THREAD_MEMBER_UPDATE`, add `client.gateway.fetchBot`, `client.application.fetchPublic`, `oauth.createState`, `oauthClient.request` (reusing OAuth discovery, budgets and secret masking), `client.roles.fetchCanManage` with opt-in `preferCache` on both role and member hierarchy checks, `GatewayOperationError`, and `permissionBits.overwrite({ id, type, allow?, deny? })`
    - Command router and guard upgrades: Narrow `context.message.guildId` to `string` across `afterParse`, `cooldown.key` and `execute` for built-in community guards, add the post-parse `afterParse` guard stage, add `guards.requireBotPermissions`, `guards.requireRoles`, `guards.guildOwnerOnly` and `guards.canManage(argumentName, options?)`, add argument `default` on `text`, `boolean`, `choice` and `custom`, add `choice` `caseInsensitive` and `text` `minLength`/`maxLength`, add focused single-command `help({ command })`, and add reaction-based confirmation prompts via `client.messages.confirm` and command context `confirm`
    - Builder and collector ergonomics: Accept ready `MessageBuilder` instances directly in `messages.send`, `messages.reply`, `directMessages.send`, `webhookClient.send` and handler `reply`, add `.tts()`, `.nonce()`, `.suppressEmbeds()`, `.suppressNotifications()` and dynamic array spreads for `addEmbeds`, `addAttachments` and `addStickers` on `MessageBuilder`, add `EmbedBuilder.from`, `.clone()` and string shorthands `.image(url)`, `.thumbnail(url)` and `.footer(text)`, and support emoji arrays and opt-in `includeRemovals` on `ReactionCollector`
    - Errors, disposal and helpers: Add `Symbol.dispose` to `ScheduledTask`, add `errors.isNotFound(error, "ban")` for `UNKNOWN_BAN`, unwrap Effect `Cause` values in `errors.apiCode` and `errors.isNotFound`, tighten `errors.match` to return a non-undefined result when `_` is supplied, infer union return types across heterogeneous handlers and reject excess handler keys, expose structured `requiredPermissions` on sensitive member-search rejections, allow `undefined` `guildId` in direct-message `links.channel` and `links.message` helpers, and support `{ color?: boolean | "auto" }` on `describeError` and `FailureReport.describe`
    - Structured logging and agent diagnostics: Promote `retryable`, `retryAfterMs` and masked `validationErrors` onto `ErrorInfo`, add top-level `hint` and monotonic per-client REST `requestId` onto `LogRecord`, mirror them and `otherErrors` in Effect log annotations, reconstruct `Retry` and `Validation` rails across serialized JSON and supervised child pretty logs, upgrade terminal pretty formatting with per-category tinting, distinct debug/info/success icons, HTTP status tinting and indented `Hint` and `Payload` rails, and rewrite packaged coding-agent guides with structured log inspection and code-lookup references
    - CLI improvements: Support subcommand `--help` and `--flag=value` syntax across `fluxerly init`, `agents`, `doctor`, `triage` and `invite`, allow offline CLI diagnostics on Node.js `< 26.13`, write all supported targets on `fluxerly agents --target all`, add `--dir <folder>`, `--strict` and an enriched `--json` schema (`schemaVersion`, `summary`, `versions`) to `fluxerly doctor`, add `--json`, `--log -`, `--timeout`, `--debug <categories>`, `--out <file>` and automatic SDK code detection to `fluxerly triage`, and add `--instance <url>` to `fluxerly invite`

### Patch Changes

- d1b368c: Fix SDK runtime bugs, timer and listener leaks, redundant REST reads, error hints and CLI diagnostics:

    - Keep `InstanceResolver.resolve` retries interruptible with one shared strict `Retry-After` parser, and use logical capped timers, Effect `Clock` propagation and distinct timeout-versus-abort handling in attachment downloads
    - Check the request abort signal on every chunk while streaming REST error bodies and ignore repeated `signal.reason` rejections during aborted body cancellation so expected aborts never record false cleanup defects
    - Fix gateway frame validation paths for invalid dispatch sequences and duplicate `READY` frames, preserve `VOICE_SERVER_UPDATE` under `gateway.ignoredEvents: "auto"`, free `PresenceOwner` community quota on clear while keeping bounded resume-clear tombstones, and switch the rate-limit alias cache to true LRU with expired-first sweeps and `stream_key` major-parameter extraction
    - Scope default event middleware cleanup to active shutdown lifecycle boundaries, check abort signals between default multi-guard steps, verify gateway connectivity and prevent reaction setup races in `messages.paginate`, and strip read-only embed fields only in `EmbedBuilder.from` and its nested setters while preserving server-only embed keys through `MessageBuilder` for local validation
    - Abort supervisor child signals on protocol failure, detach `forwardLines` drain listeners on close and keep child error listeners attached
    - Hoist member-search `ManageGuild` checks per traversal, parallelize independent permission fetches, attribute `WebhookClient.fetchMessage` routes statically, remove unresolved `retryAfterMs` and `0 ms` placeholders from error hints, harden `fluxerly doctor` `.gitignore` and JSONC parsing, and escape Windows `.cmd` arguments safely in `fluxerly triage`
    - Prevent native `client.shutdown()` from deadlocking when invoked from uninterruptible finalizers, draining event handlers, collector callbacks, `partitionReady` hooks or child fibers spawned from them, and avoid misreporting a collector-callback shutdown as `CollectorError` with reason `handler`
    - Preserve cleanup defects across draining shutdown, `onError` report-queue teardown, `ScheduledTasks` shutdown and fatal gateway closes during drain instead of dropping them
    - Make REST and event state registration interrupt-safe so `RestAdmission` request slots release cleanly on cancellation, and settle queued `client.gateway.send` calls with `ClientClosedError` when the client shuts down
    - Treat explicit `customStatus: undefined` and `{ id, name: undefined }` or `{ id: undefined, name }` emoji inputs in `presenceInput` as omitted optional fields rather than failing runtime validation under `exactOptionalPropertyTypes: false`
    - Unify terminal color and Unicode detection across CLI and SDK logging so empty `NO_COLOR=""` keeps color enabled per no-color.org while non-empty `NO_COLOR`, `FORCE_COLOR=0` and `TERM=dumb` disable automatic color, sanitize raw ANSI escapes and line breaks in pretty log output, guard log timestamp formatting against invalid dates, include `route` and `command` in log deduplication keys, and avoid repeating long handler error messages on line 1 of pretty logs when the indented error follows immediately
    - Deep-mask `FluxerlyError.details` across SDK logs, Effect log annotations, `toJSON` and supervisor forwarded output, and harden `stripAnsi` and credential masking against quadratic regular-expression backtracking
    - Strip owned-worker and rejection-scope markers from captured native logging contexts in OAuth and webhook clients so standalone loggers stay isolated from caller worker scopes
    - Preserve Effect service requirements across union `events`, union `commands` router callbacks and heterogeneous `afterParse` guard arrays, prevent silent service erasure on `PrefixCommandRouter`, and reject void or non-router functions passed to `commands.commands`
    - Harden `fluxerly doctor` semver wildcard and empty-branch range checks alongside `fluxerly triage` input handling
    - Accept explicit `undefined` on omitted or mutually exclusive optional fields under `exactOptionalPropertyTypes: false` across `encodeAttachments`, forum tag creation, `createWebhookClient`, `messages.reply`, `messages.iterateSearch` and `members.iterateSearch` while continuing to reject defined conflicting values and unknown keys

## 1003.1.1

### Patch Changes

- d07edfc: Sort `fluxerly triage` agent choices alphabetically with `Other coding agent` last, copy the handoff prompt to the system clipboard automatically when `Other` or no CLI is used, and advance the reviewed Fluxer server commit pin to `58062ed2`

## 1003.1.0

### Minor Changes

- 9afefac: Add pinned Fluxer server commit metadata, opt-in `--run "<command>"` debug trace capture, OpenCode and T3 Code launcher support, and a harness-agnostic `other` selection fallback to `fluxerly triage`

## 1003.0.0

### Major Changes

- d6f2685: Align the SDK with Fluxer commit 66cede64. Breaking changes, each with the code it affects and how to migrate:

    - `LinkChannelCreate.url` is now required and `ChannelEdit.url` no longer accepts `null` or an empty string, because Fluxer requires every link channel to carry a URL and refuses clearing it
      Affected: Code that creates a link channel without `url`, or edits a link channel with `url: null` or `url: ""`
      Migration: Pass a valid `http://` or `https://` `url` when creating a link channel, and omit `url` instead of clearing it on edit
    - `Members` adds required `fetchBan(target, options?)` for reading one user's active ban record (`GET /guilds/{guildId}/bans/{userId}`), and `GuildOperation` adds `"members.fetchBan"`
      Affected: Code that implements or fakes the `Members` interface, or switches exhaustively over `GuildOperation`
      Migration: Implement `fetchBan` on custom `Members` fakes and handle `"members.fetchBan"` in `GuildOperation` switches
    - `ResolvedInstance` adds required `proxyAttachmentsThroughApi: boolean` matching Fluxer's `features.proxy_attachments_through_api` discovery flag
      Affected: Code that constructs or fakes `ResolvedInstance` values
      Migration: Set `proxyAttachmentsThroughApi` on custom `ResolvedInstance` objects
    - `OAuthConnection` adds required `providerId: string | null` and `url: string | null`, and accepts `"oauth"` connections alongside `"bsky"` and `"domain"`
      Affected: Code that constructs `OAuthConnection` fixtures or assumes `type` is only `"bsky"` or `"domain"`
      Migration: Include `providerId` and `url` on fixtures and handle `"oauth"` connections
    - `X-Audit-Log-Reason` is now percent-encoded in UTF-8 instead of sending raw UTF-8 header bytes, matching Fluxer's header decoder
      Affected: Tests or proxies asserting raw unencoded `X-Audit-Log-Reason` bytes on the wire
      Migration: Decode `X-Audit-Log-Reason` with `decodeURIComponent` when inspecting outgoing requests
    - Default Identify wait extension for `connection.startupTimeoutMs` and `connection.recovery.attemptTimeoutMs` is now 25,000 ms (55,000 ms total with the 30,000 ms default) instead of 135,000 ms, matching Fluxer's Gleam gateway session-start budget (`shard_permit_wait_ms` plus `manager_start_timeout`)
      Affected: Deployments on slow custom instances that relied on the implicit 135,000 ms extension without configuring a deadline
      Migration: Set `connection.startupTimeoutMs` and `connection.recovery.attemptTimeoutMs` explicitly when a custom instance needs a longer startup wait
    - `GuildUnknownChannel.rawType` is now `number | null`, because Fluxer's gateway omits `type` on synthesized `CHANNEL_DELETE` dispatches when a session loses `ViewChannel`
      Affected: Code that reads `channel.rawType` as `number` without checking for `null`
      Migration: Handle `channel.rawType === null` when inspecting a `GuildUnknownChannel`
    - New parity additions, which need no change: `MessageReactionBatch` entries now expose optional `member` and populate the member cache on community reaction batches, `attachments.download` and `attachments.stream` accept Fluxer's API-proxied attachment URLs under `endpoints.apiPublic` and send the bot `Authorization` header only to verified API attachment paths (never to `endpoints.media`, external URLs or redirects), `GuildFeatureToggles.MemberDmsDisabled` (`MEMBER_DMS_DISABLED`), API error codes `unknownBan` (`UNKNOWN_BAN`), `unknownConnectionProvider` (`UNKNOWN_CONNECTION_PROVIDER`) and `communityMemberDmsDisabled` (`COMMUNITY_MEMBER_DMS_DISABLED`), member profile `bio` up to 1,000 normalized UTF-16 code units, `GuildEdit.messageHistoryCutoff` preserving `±hh:mm` offsets directly, and updated REST route and raw gateway payload types for Fluxer commit 66cede64

- 8af3fbc: Raise the minimum supported Node.js version to Node.js 26.13.0 (Active LTS) and update runtime checks and tested consumer matrices accordingly

### Minor Changes

- 32f86ed: Expand the `fluxerly` CLI for bot setup and coding agents:

    - Add `fluxerly doctor` (`--json`) to check Node.js, ESM, TypeScript, Effect, `AGENTS.md` and `.gitignore` offline
    - Add `fluxerly invite <applicationId>` (`--permissions`) to build a Fluxer bot installation URL offline
    - Add `--target agents|skill|cursor|claude|gemini|all`, `--check` and `--print` to `fluxerly agents`
    - Add `--dir <folder>` and `--pm npm|pnpm|bun` to `fluxerly init`, and refresh an existing `AGENTS.md` in place instead of refusing the folder

- 1916bc9: Improve error guidance, `describeError` output, option typo suggestions, agent guides and CLI error reporting:

    - Cover every `ApiErrorCode` and common HTTP rejection status in `apiErrorHints` and `statusHints`, differentiate empty `INVALID_FORM_BODY` rejections, and include concrete `retryAfterMs` waits where known
    - Surface retry safety (`Retry:`), SDK `apiCode`, `inputConstraint` and structured `Validation:` field entries in `describeError` and error `details`, and add icon-tagged, color-coded terminal formatting for pretty logs and `describeError(error, { color: true })`
    - Add actionable hints to `HelperError`, `AssetUrlError`, `ConnectionError`, `MessageCleanupError` and high-friction `ConfigurationError` sites, plus closest-key typo suggestions across option validators
    - Fix subjectless input validation messages in count and member-chunk operations and document owner and administrator unknown-channel count behavior
    - Expand error-handling guidance and fix the prefix-command `arguments` example in `skills/fluxerly/SKILL.md` and `agents/AGENTS.md`
    - Refresh the `fluxerly` CLI with the pixel conductor mascot and adaptive terminal styling, expand `fluxerly doctor` with offline `tsconfig.json` and installed `node_modules` drift checks, and add `fluxerly triage` for agent-assisted SDK and bot debugging with bundled `agents/TRIAGE.md`

### Patch Changes

- cd3c68a: Update the SDK runtime dependency `ws` from `8.22.0` to `8.23.0`

## 1002.0.0

### Major Changes

- ed7b0c7: Breaking changes, each with the code it affects and how to migrate:

    - A multipart request with files, as inline uploads and webhook messages send, that Fluxer answers with HTTP 503, code `SERVICE_UNAVAILABLE` and `Retry-After: 5` now fails with outcome `rejected` instead of `unknown`, sets `details.uploadSlotsBusy`, and `errors.isRetryable` returns true for it. Fluxer gives this answer when its file upload slots stay busy for 10 seconds, while it reads the files and before it applies anything, so sending the message, edit or webhook message again after `retryAfterMs` cannot duplicate it. A call that read a stream source sets `details.streamUsed` and stays not retryable, because it needs a fresh stream. Fluxer's other 503 answers keep outcome `unknown`
      Affected: Retry wrappers that use `errors.isRetryable`, which now repeat such an upload where they used to stop, and code that treats this answer as possibly applied
      Migration: Wait `retryAfterMs` before repeating the call, and pass a new stream when `details.streamUsed` is set

- ed7b0c7: Breaking changes, each with the code it affects and how to migrate:

    - Embed URLs, in the embed, its author, its footer icon and its image and thumbnail, are now checked after Fluxer's text normalization, which removes form feeds and right-to-left overrides and trims surrounding whitespace. A URL that fits 2,048 characters only after trimming is now accepted and sent as given, and a blank URL still fails. A URL with credentials, such as `https://user:pass@example.com`, now fails with reason `input` and constraint `format` before sending. Fluxer refuses credentials, so it used to fail remotely with reason `rejected`
      Affected: Code that sends URLs with credentials and handles Fluxer's refusal
      Migration: Remove the credentials from the URL, and match reason `input`
    - An `attachment://` reference in an embed image or thumbnail is now read after the same normalization and compared with the name Fluxer stores for each new upload. Fluxer turns spaces into underscores, a slash into an underscore, runs of dots into one dot, and drops characters outside letters, marks, numbers, underscores, dots and hyphens. An upload named `my photo.png` is now referenced as `attachment://my_photo.png`, and the reference `attachment://my photo.png` fails with reason `input` before sending. A reference with two dots in a row, such as `attachment://a..png`, no longer matches an upload with that name, which Fluxer stores as `a.png`
      Affected: Code that references uploads whose names Fluxer changes
      Migration: Reference the stored name, such as `attachment://my_photo.png`, and match reason `input`

- ed7b0c7: Breaking changes, each with the code it affects and how to migrate:

    - Emoji and sticker images larger than 512 KiB decoded are no longer refused locally, because Fluxer resolves the size limit per community and an instance may raise it. `emojis.create`, `stickers.create` and both `createMany` methods now send such an image, and an image Fluxer refuses as too large fails with reason `rejected` and an `apiError` with code `invalidFormBody` whose validation entry for the image has provider code `IMAGE_SIZE_EXCEEDS_LIMIT`. Base64 checks still run locally. The request body is now checked against Fluxer's fixed route limits instead: 15,029,592 encoded bytes for one upload and 36,001,112 for a batch, which fail with reason `input` and constraint `size` on `input` or `inputs`
      Affected: Code that relies on an image over 512 KiB failing with reason `input` and constraint `size` on `image` before any request
      Migration: Match an `apiError` with code `invalidFormBody` for an image Fluxer refuses as too large, and split a batch whose body exceeds 36,001,112 bytes

- ed7b0c7: Breaking changes, each with the code it affects and how to migrate:

    - Allowing `everyone` together with a nonempty `users` or `roles` list in `allowedMentions` now fails with reason `input`, constraint `relationship` and path `allowedMentions` before sending, for channel message edits and for sends, replies and webhook sends that have content or reply to a message. Fluxer reads the mention settings there and refuses that combination, so it used to fail remotely with reason `rejected` and an `apiError` with code `invalidFormBody`. A send with only embeds or files, and a webhook message edit, still send it, as Fluxer does not read the settings there
      Affected: Code that matches reason `rejected` for this mistake
      Migration: Allow `everyone` alone, or list user and role IDs without it, and match reason `input`
    - A webhook message `avatarUrl` may now hold at most 2,048 characters after Fluxer's normalization, the limit Fluxer applies, instead of 8,192. A longer URL now fails with reason `input` before sending instead of being refused by Fluxer
      Affected: Code that sends avatar URLs longer than 2,048 characters and handles Fluxer's refusal
      Migration: Use a shorter avatar URL, and match reason `input`
    - An image whose base64 has nonzero bits before its `=` padding now fails with reason `input` and constraint `format` before sending, with an explanation that names the padding. Fluxer refuses such base64, so it used to fail remotely with reason `rejected`. Buffer and other standard encoders never write it
      Affected: Code that builds base64 by hand and handles Fluxer's refusal
      Migration: Encode image bytes with `Buffer.from(bytes).toString("base64")` and match reason `input`
    - In a webhook message edit, an embed whose values are all empty strings, such as `{}` or `{ title: "" }`, now fails with reason `input`, constraint `required` and path `embeds[]` before sending. On that route Fluxer reads empty strings as absent and refuses an embed left with nothing, so it used to fail remotely with reason `rejected`. Sends, replies, channel message edits and webhook sends still accept such an embed, as Fluxer does there
      Affected: Code that edits webhook messages with embeds built from values that can be empty and handles Fluxer's refusal
      Migration: Leave such an embed out of the edit, and match reason `input`
    - A message edit without flags now fails with reason `input`, constraint `required` and path `input` before sending when it has no visible content, no embed and no attachment, such as `{ content: "" }` or `{ embeds: [] }` alone. This covers `messages.edit` and the webhook client's `editMessage`, where Fluxer reads empty content as null first. Fluxer checks the edit itself rather than the message it leaves, so such an edit used to fail remotely with reason `rejected` and an `apiError` with code `cannotSendEmptyMessage`. Content that is blank or only invisible characters, such as a zero-width space, counts as none, as in Fluxer
      Affected: Code that clears the text or the embeds of a message alone, and code that matches reason `rejected` for it
      Migration: Send the text or embeds that should stay, or include the message's current `flags` in the same edit, which Fluxer accepts with empty content, and match reason `input`
    - A message send, reply or webhook send whose content is blank or only invisible characters, with no embed, attachment or sticker, now fails with reason `input` before sending. Fluxer refuses it, so it used to fail remotely with reason `rejected`
      Affected: Code that sends whitespace as a message and handles Fluxer's refusal
      Migration: Send visible text or another part, and match reason `input`
    - An empty string in `sourceInviteCodes` of a member search, and an empty URL in `attachments.refreshUrls`, now fail with reason `input` before sending. Fluxer reads them as null and refuses the request, so they used to fail remotely with reason `rejected`
      Affected: Code that passes such lists unfiltered and handles Fluxer's refusal
      Migration: Leave empty entries out, and match reason `input`

- ed7b0c7: Breaking changes, each with the code it affects and how to migrate:

    - The route types of `client.rest.call` and the raw event's payload types now follow Fluxer's API description and documentation at commit 0098958f, with reviewed corrections where Fluxer's server sends or accepts something else. Fields that can be null or absent, and request fields Fluxer refuses, are now typed that way: `READY.guilds` can hold `{ id, unavailable: true }` placeholders, a member's `user` in the first `GUILD_CREATE` burst can hold only `id`, every audit log option is optional, the member of a `THREAD_MEMBERS_UPDATE` added member can be null, a channel `name` can be null for a group DM, a custom status can lack `expires_at` and `emoji_id`, audit log change values can be objects and lists of objects such as a forum's tags, the message edit body no longer offers `message_snapshots`, which Fluxer always refuses, and message search allows only the `current` scope, the only one Fluxer accepts from a bot
      Affected: TypeScript code that reads these raw fields as always present or assigns them where a non-null value is required, and `client.rest.call` bodies that send `message_snapshots` on an edit or another search `scope`
      Migration: Check a value for null or absence before using it, and drop the refused request fields, which Fluxer never accepted
    - New raw fields and routes, which need no change: The profile badges of `GET /users/{target_id}/profile` gain an optional `quote`, the meme object that `READY` and the favorite meme events carry gains `nsfw`, the user settings object that `READY` and `USER_SETTINGS_UPDATE` carry gains `allow_mature_content_on_ios`, guild emoji and stickers gain `nsfw`, `READY` gains `geoip_country_code`, `INVITE_CREATE` gains an optional `guild_id`, the gateway user object gains the partial user fields such as `id` and `username`, member list items carry the member's presence, and thread member `id` and `user_id` are always present. `client.rest.call` also types Fluxer's public read routes `GET /invites/{invite_code}`, `GET /instance/badges`, `GET /.well-known/fluxer`, `GET /ip` and `GET /oauth2/applications/{id}/public`, and `GUILD_HEALTH_UPDATE`, which Fluxer sends but does not document, is part of the raw event's types and counts as documented

- ed7b0c7: Lists that Fluxer caps at 10,000 entries now fail before sending when they are longer, with reason `input`, constraint `length` and an explanation that names the cap. This covers `permissionOverwrites` on channel creation and channel edits, channel position updates, role position updates and role hoist position updates. Fluxer refuses such a list, so it used to fail remotely

    - Channel, role and role hoist position updates no longer check their encoded size, since 10,000 entries stay far below Fluxer's body limits. A position list that used to fail on its size now fails on its entry count
      Affected: Code that sends more than 10,000 entries in one of these lists, or matches constraint `size` on a position update
      Migration: Send at most 10,000 entries, and match constraint `length`

- ed7b0c7: IDs with surrounding whitespace are now accepted wherever the SDK takes an ID. Fluxer trims the IDs in REST paths, queries and bodies and then requires a decimal without leading zeros from 0 through 9223372036854775807. A few Fluxer inputs are not trimmed, such as gateway IDs, a webhook's thread ID and a reaction's custom emoji ID, and the gateway also refuses 0. The SDK now trims each ID once and sends the trimmed ID everywhere, including those inputs, and uses it for the result and the cache, so `client.channels.fetch(" 123 ")` reads `/channels/123` and `client.channels.get(" 123 ")` finds the cached channel. This covers IDs in arguments, in input objects and in ID lists, cache lookups and deletes, gateway requests such as member chunks and member presence, the `snowflakes` and `format` helpers, asset URL builders and command owner IDs. Gateway requests and local filters such as collectors also require a positive ID. An ID that is not such a decimal after trimming still fails before sending, with the same reason and path as before

    - An ID above 9223372036854775807 now fails before sending with reason `input`, or with the configuration error an option uses for an invalid ID. Fluxer refuses such an ID, so it used to fail remotely in a REST call. The helpers and asset URL builders already refused it
      Affected: Code that passes IDs above the signed 64-bit maximum and handles Fluxer's refusal
      Migration: Pass IDs Fluxer issued, and match reason `input`
    - `snowflakes.isValid` now returns true for an ID with surrounding whitespace, and `snowflakes.parse`, `format.userMention` and the other helpers accept it and use the trimmed ID
      Affected: Code that uses `snowflakes.isValid` to require an ID without whitespace
      Migration: Compare the value with its `trim()` as well when the exact form matters

- ed7b0c7: Names, codes, reasons, path values and link URLs now follow what Fluxer checks after its normalization, which removes U+000C and U+202E and trims whitespace. The SDK still sends the string as given, except for invite codes and Unicode reaction emoji, which it now sends normalized. What is accepted now, and what now fails with reason `input` before sending:

    - Emoji names in `emojis.create`, `emojis.edit` and `emojis.createMany` are checked after normalization, so a name with surrounding whitespace, a form feed or U+202E around 2 through 32 ASCII letters, digits or underscores is accepted, where it used to fail
    - The `guilds.editVanityUrl` method accepts the codes Fluxer turns into a valid one: It lowercases the code, turns each whitespace run into a hyphen and collapses repeated hyphens, so `My   Code` is stored as `my-code`. The answer is compared with that normalized code, so an accepted input no longer fails as a mismatch
    - The `guilds.editVanityUrl` method now refuses a code whose normalized form contains `fluxer` with reason `input` and constraint `allowedValue`, as Fluxer always refuses it, so it used to fail remotely
      Affected: Code that sets vanity codes containing fluxer and handles Fluxer's refusal
      Migration: Choose a code without fluxer, and match reason `input`
    - An `auditReason` is now measured after normalization. A reason of only U+202E, or that is empty after removing it, now fails with reason `input` and constraint `length`, because Fluxer silently drops such a reason and records the entry without it. A reason longer than 512 code units that shrinks to 512 or fewer once U+202E is removed is now sent
      Affected: Code that sends a reason made only of U+202E and expects it to be recorded
      Migration: Send a reason with visible text, and match reason `input`
    - A reaction emoji may now hold at most 64 UTF-16 code units after normalization, the limit Fluxer applies, instead of 128. A name that normalizes to nothing, such as U+202E alone, fails too
      Affected: Code that reacts with Unicode text of 65 through 128 code units
      Migration: Use an emoji of at most 64 code units, and match reason `input`
    - An invite code in `invites.fetch` and `invites.delete` may now hold at most 256 UTF-16 code units after normalization, where it had no limit. A code that normalizes to nothing fails too
      Affected: Code that passes codes longer than 256 code units and handles Fluxer's refusal
      Migration: Use a shorter code, and match reason `input`
    - A webhook token for `createWebhookClient` may now hold at most 256 characters, the limit Fluxer applies, instead of 512. A longer token fails with a configuration error
      Affected: Code that passes tokens longer than 256 characters
      Migration: Use the token Fluxer issued
    - A link channel `url` in `channels.create` and `channels.edit` now fails with reason `input` unless its normalized value is at most 2,048 code units, starts with `http://` or `https://`, parses as a URL and holds no `@` before its path, so no user name or password. It used to accept any absolute URL, such as `ftp://` or one with credentials, which Fluxer refuses. A URL with a form feed or U+202E that Fluxer removes before parsing is accepted
      Affected: Code that sets link URLs with other schemes, with credentials or over 2,048 code units, and handles Fluxer's refusal
      Migration: Use an http or https URL without credentials, and match reason `input`
    - A webhook message `avatarUrl` is now checked as Fluxer checks it, after the same normalization as a link channel `url`: It must start with `http://` or `https://` in lowercase and hold no `@` before its path. So `HTTPS://cdn.example.com/a.png` and `https://@cdn.example.com/a.png` now fail with reason `input` before sending, where Fluxer used to refuse them, and a URL with a form feed or U+202E that Fluxer removes is now sent
      Affected: Code that sends avatar URLs with an uppercase scheme or an `@` before the path and handles Fluxer's refusal
      Migration: Use a lowercase `https://` URL without credentials, and match reason `input`

- ed7b0c7: Message nonces, message search text and attachment content types are now checked the way Fluxer checks them: After removing form feeds and U+202E and trimming surrounding whitespace. The SDK still sends the value as given. Breaking changes, each with the code it affects and how to migrate:

    - A blank message nonce, such as `" "`, now fails with reason `input`, constraint `length` and path `nonce` before sending, for message sends, replies, forwards and webhook sends. Fluxer refuses it after trimming, so it used to fail remotely with reason `rejected`. A nonce whose surrounding whitespace takes it over 32 UTF-16 code units is now sent, as Fluxer accepts it and keeps the trimmed form
      Affected: Code that sends nonces built from values that can be blank and handles Fluxer's refusal
      Migration: Send a nonce with at least one visible character, or omit it for the SDK's own, and match reason `input`
    - Blank text in a message search, in `content`, `contents`, `exactPhrases`, the embed provider, link hostname and attachment filename and extension filters and their exclusions, now fails with reason `input` before sending. Fluxer refuses it after trimming, so it used to fail remotely with reason `rejected`. Text whose surrounding whitespace takes it over the limit is now sent, as Fluxer accepts it
      Affected: Code that searches with text that can be blank and handles Fluxer's refusal
      Migration: Leave blank filters out of the query, and match reason `input`
    - A blank attachment `contentType`, such as `" "`, now fails with reason `input` and path `attachments[].contentType` before sending. Fluxer refuses it after trimming, so it used to fail remotely with reason `rejected`. A content type whose surrounding whitespace takes it over 255 characters is now sent
      Affected: Code that sets content types from values that can be blank
      Migration: Omit `contentType` when there is none, and match reason `input`

- ed7b0c7: Breaking changes, each with the code it affects and how to migrate:

    - Attachments larger than 50 MiB are no longer refused locally, because Fluxer now lets an instance give a bot a higher limit. Fluxer decides how large each file may be: A bot gets the lower of the instance's attachment limit and its bot attachment limit, which is 50 MiB unless the instance raises it for that bot or community, and a webhook gets the limits of the user who created it. Message sends, replies and edits and webhook messages now send such a file, and a file Fluxer refuses as too large fails with reason `rejected` and an `apiError` with code `fileSizeTooLarge`. An inline multipart upload more than 64 MiB over the limit may instead end with Fluxer closing the connection, which fails with reason `network`. File and stream sources accept any nonnegative safe integer size, and signed upload plans accept parts larger than 50 MiB, which Fluxer plans for files over 1,000 MiB. The client's `uploads.maxBytes` budget and a webhook client's `uploadMaxBytes`, 100 MiB by default, still apply
      Affected: Code that relies on a file over 50 MiB failing with reason `input` before any request, for example to tell users a file is too large
      Migration: Match an `apiError` with code `fileSizeTooLarge` for a file Fluxer refuses, and raise `uploads.maxBytes` or `uploadMaxBytes` to send files larger than 100 MiB

- ed7b0c7: URLs that the SDK checks before sending now also follow Fluxer's host rules: The host must be an IP address or a domain name with a top-level domain, without a trailing dot, an underscore, a label that starts or ends with a hyphen or a label over 63 characters, and a port must be 1 through 65535. The URL may hold no whitespace or angle brackets after Fluxer's normalization. This covers link channel `url` in `channels.create` and `channels.edit`, webhook message `avatarUrl`, and embed URLs, author and footer icons and image and thumbnail URLs. The top-level domain rule applies locally only when the client targets hosted Fluxer. A client or webhook client created with a custom `instance` skips only that rule locally and leaves it to that server, because a Fluxer server in development mode skips it too. A numeric top-level domain and every other host rule still apply there

    - A URL such as `https://a_b.example.com` on any instance, or `http://localhost:3000` or `https://intranet/build` on hosted Fluxer, now fails with reason `input` before sending, and the explanation states the host rule. Fluxer refuses such a URL, so it used to fail remotely
      Affected: Code that sends URLs with such hosts and handles Fluxer's refusal
      Migration: Use a public host name with a top-level domain or an IP address, and match reason `input`

### Minor Changes

- ed7b0c7: Empty strings now work where Fluxer accepts them. Routes that read their body through Fluxer's validator turn an empty string into null before checking it, so the SDK sends an empty string as given on a field that accepts null, where it used to fail with reason `input`:

    - The `guilds.edit` method accepts an empty `systemChannelId` or `afkChannelId`, which turns that channel off, and an empty `messageHistoryCutoff`, which turns history access off. An empty `contentWarningText` was already sent, and its reference now says Fluxer stores it as null, which restores the default warning
    - The `members.editSelf` method accepts an empty `nickname`, `bio` or `pronouns`, which clears it, and `members.setNickname` accepts an empty nickname, which clears it. A blank bio or pronouns still fails, as Fluxer refuses it
    - The `members.timeout` method accepts an empty `timeoutReason`, which means no reason. The `members.move` method accepts an empty channel ID, which disconnects the member, and an empty `connectionId`, which targets every connection like an omitted one
    - The `guilds.editVanityUrl` method accepts an empty code, which removes the vanity URL like null
    - The `directMessages.editGroup` method accepts an empty `name`, which clears it, an empty `ownerId`, which Fluxer ignores, and empty nickname values, which clear them. Its reference now says that Fluxer reads a `nicknames` object whose values are all null or empty, or an empty object, as null for the whole field, which clears every nickname and needs ownership
    - The `channels.create` method accepts an empty `topic`, `url` or `parentId`, which means none, and `channels.edit` accepts an empty `topic`, `url` or `rtcRegion`, which clears it, and an empty `name`, which Fluxer ignores. Forum tags and the default reaction accept an empty `emojiId` or `emojiName`, which means no emoji, and `channels.reorder` accepts an empty `parentId` or `precedingSiblingId`, which means the same as null
    - Sticker creation accepts an empty `description`, which is sent as null, as sticker edits already did
    - A message edit with flags no longer needs visible content, an embed or an attachment, as Fluxer accepts any edit with flags. So `{ attachments: [], flags }` clears the files where it used to fail with reason `input`. A voice note may have blank or invisible content, which Fluxer does not count as content

- ed7b0c7: The SDK now allows what Fluxer allows:

    - The `messages.fetchHistory` method accepts `before` and `after` together and returns the newest messages between them, as Fluxer does. It also accepts `around` together with `before` or `after` and sends them all, while Fluxer ignores `before` and `after` for such a page, so the page is no longer checked against them. In a thread they can still decide whether Fluxer adds the thread's starter message. A page between `before` and `after` in a thread also accepts the starter message, whose ID is the thread ID, which Fluxer adds whenever `after` is below it, even when `before` is at or below it, where such a page used to fail with reason `response`
    - The `guilds.fetchPage` method and the OAuth client's `fetchGuilds` accept `before` together with `after`, as Fluxer does, which uses `after` and ignores `before`
    - A webhook message edit accepts empty embed strings, because Fluxer reads its body through a step that treats an empty string as absent everywhere except in fields. An author with an empty `name`, a footer with empty `text`, and an image or thumbnail with an empty `url` used to fail with reason `input` there, and Fluxer drops each of them with its other values, which the SDK now sends unchecked. An empty `url`, `timestamp`, `iconUrl` or media `description` is accepted the same way. Sends, replies, channel message edits and webhook sends keep their checks, since Fluxer takes an empty string literally on those routes
    - Image fields accept base64 image data alone or after any data URI header, as Fluxer reads the text after the first comma and detects the format from the bytes. That covers `guilds.edit`, `members.editSelf`, role icons, webhook avatars, `directMessages.editGroup` and emoji and sticker images. An empty string in a nullable image field, and in a role's `unicodeEmoji`, now clears it like null, as Fluxer reads it as null on those routes
    - Channel creation and edits and opening a DM accept bodies up to Fluxer's default limit of 15,029,592 bytes instead of 4,194,304
    - A message or webhook message edit that omits `attachments` may use `attachment://name` in an embed image or thumbnail for a file the message already has. Fluxer resolves the name and moves that file into the embed, and refuses an unknown name with reason `rejected`. An edit with an attachments list still names only its new uploads
    - The `guilds.edit`, `members.editSelf` and `directMessages.editGroup` methods accept bodies up to Fluxer's limits for their routes, 56,972,632, 29,010,604 and 15,029,592 bytes, instead of 4,194,304, so their images can be as large as Fluxer allows, 10 MiB by default. The default `rest.queuedJsonMaxBytes` is now 67,108,864 (64 MiB) instead of 4 MiB, so such a request also fits the REST queue. Large image data URIs are checked in one pass, so they no longer exhaust the stack
    - The `attachments.download` and `attachments.stream` methods accept any positive safe integer `maxBytes` instead of at most 50 MiB, because Fluxer decides how large an attachment may be. A buffered download holds that many bytes in memory, so stream large files
    - The profile badges from `users.fetchProfile` carry the holder's Operators' wall `quote` when Fluxer sends one

- ed7b0c7: When `connection.startupTimeoutMs` and `connection.recovery.attemptTimeoutMs` are left at their 30,000 ms defaults, sending Identify now extends the deadline by 135,000 ms. Fluxer may hold an Identify in its queue for up to 60 seconds and gives a session start up to 135 seconds, as during a gateway rollout, so a 30-second attempt could give up on a session Fluxer would still start and then queue again from the back. Under heavier load Fluxer holds such an Identify and retries it itself while the connection stays open. Startup gets the extension once, when its first Identify is sent, and each recovery attempt gets it when it sends Identify. Discovery, the socket, HELLO and a Resume keep the 30-second deadline, since Fluxer imposes no such wait on them, and so does automatic sharding's community count. A value the caller sets stays one fixed deadline that Identify does not extend
- ed7b0c7: Null now works where Fluxer accepts it in messages:

    - Message sends, replies, forum posts, webhook sends, message edits and webhook message edits accept `content: null`, as Fluxer does. A send then has no text and needs an embed, a file or a sticker, and an edit clears the text, as an empty string does, so an edit without flags needs an embed or a file. On sends, replies and channel message edits Fluxer still reads `allowedMentions` when content is null, so the rule against `everyone` with listed users or roles applies there as it does with text. The types of `MessageContent`, `MessageBody` and `WebhookMessageEdit` now allow null
    - A new attachment accepts null for `title`, `description`, `duration` and `waveform`, which Fluxer stores as none, where it used to fail with reason `input`. A voice note still needs a waveform and a duration, so null for either fails as omitting it does. A webhook send accepts null only for `title`, because Fluxer's multipart webhook schema refuses null for the others, so those still fail with reason `input`
    - Webhook sends accept null for `username` and `avatarUrl`, which keeps the webhook's own name and avatar, as Fluxer does, where they used to fail with reason `input`
    - A webhook forward accepts `everyone` together with listed users or roles in `allowedMentions`, as Fluxer reads no mention settings on a forward, where it used to fail with reason `input`
    - An embed image or thumbnail `attachment://` reference may name a stored filename that several new uploads share, as Fluxer accepts, where it used to fail with reason `input`. Fluxer puts the last of those uploads into the embed

- ed7b0c7: `stickerIds` may now be null on message sends, replies, direct messages, the first message of a forum or media post and webhook sends and replies, as Fluxer accepts it there. The SDK sends null as given, and Fluxer reads it as no stickers, so such a message still needs content, an embed or an attachment. Null used to fail before sending with reason `input`
- ed7b0c7: A webhook forward may now carry `content` that is null, empty or blank and empty `embeds`, `attachments` and `stickerIds` lists or null `stickerIds`, as Fluxer accepts them beside a forward. The SDK sends them as given. Other text, an embed, an upload or a sticker beside a forward still fails before sending with reason `input`. Fluxer counts a zero-width space as text, so content made of one fails too

### Patch Changes

- ed7b0c7: Fluxer refuses stickers and new reactions with custom emoji from an age-restricted community outside that community, whatever the bot's permissions, and they then fail with an `apiError` with code `missingPermissions`. Adding to a reaction already on the message still works. Such an emoji in message text sent or edited outside its community becomes plain `:name:` text. The references of `messages.addReaction`, `stickerIds` and `format.customEmoji`, and the emoji and stickers guide, say so, and the missing-permission hints of sends and reactions mention it
- ed7b0c7: Embed fields now accept an empty `name`, as Fluxer does. A field name may hold 0 to 256 UTF-16 code units and a value 0 to 1,024, both measured after Fluxer's normalization, so a blank name counts as empty. An empty or blank field name used to fail with reason `input` before sending. Fluxer's documentation still says field names hold 1 to 256 characters, but its server accepts and stores empty names, and the SDK follows the server
- ed7b0c7: Requests now send what Fluxer accepts:

    - An empty `query` in `members.search` or `discovery.search`, an empty `tag` in `discovery.search` and an empty `name` in `threads.search` are left out of the request, so they match everything like an omitted value. Fluxer refused them, so such searches used to fail with reason `rejected`
    - A `messageHistoryCutoff` in `guilds.edit` with an offset such as `+01:00`, or with the end-of-day time `24:00:00`, is now sent as the same instant in UTC with a `Z` suffix, keeping its fraction digits, because Fluxer accepts only that form. Such values used to fail with reason `rejected`
    - The references now say that discovery searches accept only the language codes Fluxer supports, such as `en-US`, `fr` or `pt-BR`, and that `GuildVerificationLevels.Low` requires a verified account, which is a verified email address on instances that send email

- ed7b0c7: The explanation for an invalid ID now says why IDs must be decimal strings: JavaScript numbers cannot hold Fluxer IDs exactly. An ID passed as a number still fails before sending with reason `input`, even though Fluxer accepts JSON integers, because a number holding a real Fluxer ID has already lost digits
- ed7b0c7: A malformed response now names the field that failed in `responseField`, such as `embeds.0.timestamp`. A message with a bad embed, attachment or other nested part used to be reported as a later field the decoder went on to read, such as `stickers`. Forum post data now names a malformed owner instead of the first message, a discovery search names the result that failed instead of the last one, and a webhook names the nested field of a malformed source community or channel instead of the whole source
- ed7b0c7: Invite codes and Unicode reaction emoji now receive Fluxer's normalization before the SDK checks and sends them. Fluxer removes U+000C and U+202E from these path values and trims whitespace, and the SDK now does the same and uses the result

    - The `invites.fetch` and `invites.delete` methods accept a code with surrounding whitespace, a form feed or U+202E, such as `" FixtureCode "`, where padding used to fail with reason `input`. The request carries the normalized code, and Fluxer's answer is compared with it, so a code holding U+202E no longer fails as a response mismatch. An answer for a different code now names that mismatch instead of the last field read
    - Reaction operations accept Unicode emoji with surrounding whitespace, a form feed or U+202E, such as `" 👍 "`, and send the normalized emoji. A reaction collector's `emoji` selector uses the normalized emoji too, so a selector holding U+202E or padding now matches the reaction Fluxer stores

## 1001.0.0

### Major Changes

- 37106cd: Breaking changes, each with the code it affects and how to migrate:

    - Effect 4.1.2 or a later Effect 4 release is required. The `effect` peer range is now `^4.1.2`, so bot projects get at least the Effect version with the fix for Node.js-only type checks. With Effect 4.1.0, a TypeScript project that imports Effect or `@neontechspace/fluxerly/effect` with `@types/node` 22 or 24, no `DOM` library and `skipLibCheck` off fails to compile, because Effect's crypto declarations name global `CryptoKey` and `JsonWebKey` types that only the `DOM` library declares. Effect 4.1.1 fixed this. Projects that include the `DOM` library, such as those from `fluxerly init`, which use TypeScript's default libraries, or that enable `skipLibCheck` were not affected by that error
      Affected: Projects on Effect 4.1.0 or 4.1.1, which now get a peer dependency conflict on install that npm 7 and later treat as an error
      Migration: Update Effect to 4.1.2 or a later Effect 4 release, for example with `npm install effect@4`, `pnpm add effect@4` or `bun add effect@4`. No code changes are needed

    - The `client.on`, `client.subscribe` and command router `attach` methods now reject an option they do not support, such as a misspelled `maxPendingMesages`, with `ConfigurationError` for field `eventOptions` and a hint that names the closest supported option, as `runBot` and `waitFor` already did. An unsupported option used to fall back to its default without a word. A subscription accepts only `maxPendingMessages` and `maxPendingBytes`, and no longer honors `overflow` or `partition`
      Affected: Options objects passed in from JavaScript or held in a variable, such as `client.subscribe("typingStart", { overflow: "dropOldest" })`
      Migration: Remove unsupported keys, and pass `overflow`, `partition` and `concurrency` to a handler registered with `client.on`

    - The test kit's `next`, `idle` and `say` waits now reject an option they do not support with `ConfigurationError` and a hint that names the closest option. A misspelled `timeOutMs` used to leave the wait without a deadline
      Affected: Tests that pass a misspelled or unsupported wait option
      Migration: Use only `timeoutMs`, plus `message` for `say`

    - A failed `messages.cleanup` is no longer retryable. The `errors.isRetryable` helper returns false for it, because a preview plan works only once, and a cleanup stopped by a full queue, a rate limit, a network failure or its deadline now says to preview again for the rest instead of to retry
      Affected: Retry wrappers around `messages.cleanup` that rely on `errors.isRetryable`
      Migration: Call `messages.previewCleanup` again and clean up the new plan

    - A message send, reply, webhook message or upload that read an attachment from a `ReadableStream` and was then rate-limited is no longer retryable. Its error sets `details.streamUsed`, and `errors.isRetryable` returns false for it, because repeating the call would send the used stream. A Blob, a File and a stream the upload never read stay retryable
      Affected: Retry wrappers that rely on `errors.isRetryable` around sends with stream attachments
      Migration: Wait the reported delay, then send again with a new stream or with the file as bytes

    - Network failures and timeouts from `directMessages.fetchLatestMessages` and `messages.previewCleanup` now make `errors.isRetryable` return true after dispatch, because both operations only read data
      Affected: Retry wrappers that use `errors.isRetryable`, which may now repeat these calls where they previously stopped
      Migration: Check the wrapper's retry count and total deadline for these reads. The SDK does not add automatic network retries to the latest-message POST

    - Using one attachment stream a second time now fails with reason `input` and `inputValidation.path` `stream`, which is not retryable, instead of reason `busy`. Overlapping `next` calls on one default API stream still fail with `busy`
      Affected: Code that matches reason `busy` around a second read of the same stream
      Migration: Call `attachments.stream` again for a new stream, and match reason `input`

    - A REST request whose JSON body is larger than `rest.queuedJsonMaxBytes`, or whose attachments are larger than `uploads.maxBytes`, now fails with reason `input` and `inputValidation.path` `body` or `files` instead of `busy`. It can never be sent, so `errors.isRetryable` returns false for it, and its message names the limit, `uploadMaxBytes` for a webhook client. Reason `busy` again means only that the request queue or upload budget is full for now, so a later retry can succeed
      Affected: Code that treats reason `busy` as a full queue and retries later
      Migration: Match reason `input`, and make the body or files smaller or raise the limit

    - Fluxer codes a bot can reach now have their own `apiError.code` and a hint instead of being called a code the SDK does not describe: `userNotInVoice` for a move or disconnect of a member who is not in voice, `nsfwContentAgeRestricted` for a forward of age-restricted content into a channel that is not age-restricted, `singleCommunityCannotLeave` for leaving the community of a single-community instance, and `discoveryDisabled`, `discoveryInsufficientMembers`, `discoveryAlreadyApplied`, `discoveryApplicationNotFound` and `discoveryApplicationAlreadyReviewed` for discovery applications. These codes now appear in `apiError` and `details.apiError` and leave `details.providerCode` unset
      Affected: Code that matches these codes in `details.providerCode`, such as `error.details.providerCode === "USER_NOT_IN_VOICE"`
      Migration: Match `error.apiError?.code` instead, such as `"userNotInVoice"`

    - An HTTP 429 that does not identify its limit, with no `X-RateLimit-Bucket` or `X-RateLimit-Scope` header and no JSON body with a boolean `global` member, as when a proxy in front of the API answers, now pauses every API request of the client for its wait instead of only that route's bucket. After that pause one request goes first, and only that request's own answer ends the pause. Repeated unidentified 429s on it double the asked wait, up to a minute, with up to one second of jitter
      Affected: Requests on other routes whose deadline is shorter than the pause, such as `guilds.fetch(id, { timeoutMs: 5_000 })` while a proxy rate-limits a member read for 60 seconds, which now fail with reason `rateLimit`
      Migration: Allow for client-wide pauses in deadlines, or have the proxy send a header that names the limit

    - A 429 whose body asks for less time than its `Retry-After` header now waits for the header. Fluxer rounds that header up to whole seconds, so an ordinary Fluxer 429 can wait up to about one second longer than its body's `retry_after`
      Affected: Rate-limited calls with a short deadline, such as `messages.fetch(target, { timeoutMs: 1_000 })`, which can now fail without waiting
      Migration: Give rate-limited calls at least the header's whole-second wait in `timeoutMs`

    - The `RateLimitObservation` type gains the required `pause` field. It is `"client"` for a global limit or a client-wide pause after an unidentified 429, and `"bucket"` for a limit Fluxer identifies as a route limit. An unidentified 429 keeps `global: false`. The `ratelimit.wait`, `ratelimit.deadline` and `ratelimit.notResent` records produced from a received 429 carry the same `pause`, while a queued request rejected against an already known pause may omit it. The `rest` part of `ClientDiagnostics` gains the required `rateLimitHold` field in both APIs
      Affected: Code that builds these objects by hand, such as a test of an `observe` callback or a health check fed fake diagnostics
      Migration: Add `pause: "client"` to global-limit observations and observations of unidentified limits, or `pause: "bucket"` to route-limit observations. Add `rateLimitHold: null` to fake REST diagnostics when no request is held

    - The gateway payload limit is now 16,384 bytes, as Fluxer allows, instead of 4,096. The `gateway.send` method, `members.iterateChunks` and presence member selections accept larger requests, and a presence selection with 19-digit IDs now holds about 740 members instead of about 180. Fluxer instances older than October 2026 still allow only 4,096 bytes and close the connection with 4002 for a larger message, which stops the shard
      Affected: Bots on such older self-hosted instances that relied on the SDK refusing a larger request before sending it
      Migration: Keep each gateway request at 4,096 bytes or less until every target instance is updated

    - The Effect `CommandRequirements` and `registerMany` now count the services of a guard, `onReject` or cooldown store in an optional property, such as a guard that a command factory adds only when it is given. The Effect `runBot`, `defineBot` and `createTestBot` count them too. Such a command used to compile without its services and fail with "Service not found" when used
      Affected: Effect code that runs such commands without providing those services, which no longer compiles
      Migration: Provide the named services, such as with `Effect.provide(AuthLive)`

    - The `webhooks.fetch`, `webhooks.fetchForChannel` and `webhooks.fetchForGuild` methods take `RequestOptions` instead of `AuditedRequestOptions`, so an `auditReason`, which these reads always rejected at runtime, no longer compiles
      Affected: Only calls that already failed at runtime
      Migration: Remove `auditReason` from webhook reads

    - The `Instance` interface gains the required `fetchBadges` method, and a webhook client's `instance` is now typed as `Pick<Instance, "resolve">`, in both APIs
      Affected: Code that passes a webhook client's `instance` where an `Instance` is expected, and hand-written `Instance` fakes
      Migration: Type such parameters as `Pick<Instance, "resolve">`, and add `fetchBadges` to fakes

    - The `Threads` interface gains the required `iterateArchived` and `fetchPostData` methods, and the `OAuthClient` interface gains the required `fetchAuthorization` method, in both APIs
      Affected: Hand-written `Threads` or `OAuthClient` fakes and wrapper classes that implement these interfaces
      Migration: Add the new methods, or type code that uses only some methods with `Pick`, such as `Pick<Threads, "create">`

    - The default test kit's `TestClient` and `TestBot` interfaces gain the required `advance(ms)` method of the new manual clock
      Affected: Hand-written test doubles or wrapper classes that implement these interfaces
      Migration: Add `advance`, or derive the double from `createTestClient`

    - The test kit records request URLs on the hosted API address `https://fluxer.com/api/v1/...` instead of `https://api.fluxer.app/v1/...`, since hosted Fluxer moved its API there. Request paths are unchanged
      Affected: Tests that compare the full URL of a recorded request
      Migration: Compare the request path, or expect `https://fluxer.com/api/v1/...`

    May affect some code:

    - Closed unions that the SDK returns gain members: `ApiErrorCode`, `ApiProviderCode` and `ApiValidationCode` for the new Fluxer codes, `ChannelOperation`, `GuildOperation`, `OAuthOperation` and `PaginationOperation` for the new methods, the `operation` and `reason` of `HelperError` for `voiceWaveform`, and `ConfigurationError.field` for a scheduled task's `name`. An exhaustive check such as `const unreachable: never = error.apiError.code` no longer compiles
      Migration: Handle the new members or add a default branch

    - The hosted `links` helpers now build `https://fluxer.com` URLs, since hosted Fluxer moved its web app there. The `links.channel` and `links.message` helpers return `https://fluxer.com/channels/...`, and `links.installation` returns `https://fluxer.com/oauth2/authorize?...`, the installation page itself. The previous `fluxer.app` and `api.fluxer.app` URLs only reached these pages through a redirect. Links from `client.instance.resolve()` still use the instance's own web app
      Migration: Update code or tests that compare the exact URL string

    - The SDK reads hosted Fluxer's instance information from `https://fluxer.com/.well-known/fluxer` instead of `https://fluxer.app/.well-known/fluxer`, which now only redirects. Startup needs one request fewer, and the startup log line and its `instance` field name `fluxer.com`. Saved sessions keep working
      Migration: Update log filters or network allowlists that name `fluxer.app`

### Minor Changes

- 37106cd: Errors classify failures more precisely and give better hints:

    - A failed `directMessages.fetchLatestMessages` call is now reported as a read. A network failure or timeout no longer says the change may have been applied, `details.read` is true, and `errors.isRetryable` returns true for it. The SDK still does not send it again automatically
    - A failed `messages.previewCleanup` now counts as a read. Its error no longer warns that a change may have applied, and `errors.isRetryable` returns true when a network failure or timeout interrupted it. A failed cleanup batch keeps its warning. A `members.fetchCanManage` whose answers cannot be evaluated, such as a member with a role missing from the role list, now also fails as a read without that warning
    - A message send, reply, webhook message or upload that read an attachment from a `ReadableStream` and was then rate-limited now sets `details.streamUsed`, so `errors.isRetryable` returns false, because repeating the call would send the used stream. Its hint says to wait and send again with a new stream or with the file as bytes. This covers inline uploads and presigned uploads, whose stream is read before the message request. A stream the upload never read, such as an inline upload rate-limited while an earlier file was still being sent, and a Blob or File stay retryable. The `MessageError` constructor accepts `streamUsed` like the other operation errors
    - A webhook message, or a message on an instance without direct uploads, that carries a Blob, File or stream attachment and is rate-limited now logs a Warn record with the new code `ratelimit.notResent` before it fails with reason `rateLimit`. Its body cannot be sent twice, so the SDK cannot wait and send it again
    - Shutdown during an attachment download now fails it with `ClientClosedError`, as documented, instead of a retryable network failure. This covers opening the download in both APIs and reading a buffered download
    - A response that describes another resource than the one requested, such as a member read that returns a different user, now fails with `details.responseField` `targetMismatch`. This covers reads of users, communities, channels and members, edits of communities, channels and threads, active thread lists, created invites and opened direct messages. The error no longer names an unrelated field, such as `Field flags is missing or has the wrong type`
    - A success status other than the one an operation expects now fails with `details.responseField` `status`, and its `rest.responseRejected` record names that check in `fields.field`. An attachment upload plan or completion answer of the wrong shape names `attachments` or `uploads`
    - An `OAuthOperationError` with reason `response` now names the field Fluxer's answer got wrong in `details.responseField` and in its message, such as `expires_in`, as REST errors already do. The value itself is never kept. The constructor accepts the new `responseField` option
    - A Fluxer validation entry that names a field without a code, such as an invalid badge cursor for `instance.fetchBadges`, is now kept in `apiError.validationErrors` with its `path` and an empty `providerCode`. It used to be dropped, which left an empty list
    - An error's `toJSON` now follows an ordinary `Error` cause's own cause, such as the DNS failure inside a `TypeError: fetch failed`, as an optional nested `cause`, with the same masking and nesting limit as SDK causes
    - A defect in the cleanup of an Effect scheduled task that shutdown interrupted, such as a scoped resource whose release fails, now fails shutdown and is logged as `lifecycle.cleanupFailed`, so `runBot` ends with a failure and the process exits with code 1. It used to be logged as a task failure while shutdown succeeded
    - A defect raised in the cleanup of a native `onError` hook that shutdown interrupted now fails shutdown as a cleanup fault and is logged as `lifecycle.cleanupFailed` and counted, as other cleanup faults are. It used to be dropped, so shutdown reported success
    - A wrong or deleted webhook token, which Fluxer answers with `UNKNOWN_WEBHOOK` and HTTP 404, now logs the promised `rest.rejected` Warn and gets the hint to check the webhook ID and token, instead of a hint about bot access. Other 404s, and a bot looking up a missing webhook, are unchanged
    - A download that the media server refuses with a non-2xx status now says the media server refused it and suggests fetching the message again for a current URL, instead of saying the answer had the wrong format and pointing at test fixtures
    - A rejection with HTTP 423, which Fluxer sends while another change holds a role order, channel order or community settings lock, now has a hint to wait `retryAfterMs` and send again

    These messages and hints change:

    - A refused send or typing request names Send messages in threads for threads, and a refused channel deletion names Manage threads for threads
    - A refused `channels.edit` on a thread explains Fluxer's thread rules: Renaming or archiving another member's thread, changing its slowmode or flags, unlocking it or changing a locked thread needs Manage threads in the parent channel
    - Timed-out bots and text blocked by an instance's content filter get their own hints instead of the permission and role hint
    - The `CONTENT_BLOCKED` hint says that text, a link or a file can be blocked, since Fluxer also blocks uploads by file hash
    - The hint for `featureTemporarilyDisabled` no longer says to retry later. Fluxer sends it when instance staff turned the operation off for the community or the instance, so it says that retrying does not help
    - The `explicitContentCannotBeSent` code has a hint that names the community's explicit content filter and a direct message recipient's media setting
    - The `DIRECT_MESSAGES_DISABLED` code now says the Fluxer instance turned off direct messages, not that the recipient refuses them
    - The `CANNOT_MODIFY_SYSTEM_WEBHOOK` code now says Fluxer does not allow editing, pinning or starting a thread from a system message, and gets a hint
    - The missing-access hint covers private threads the bot was not added to
    - The `rest.rejected` hint names Send messages only for sending a message, and role order only for actions on one member, so clearing reactions or reading bans no longer gets the wrong fix
    - The `rest.rejected` Warn for a refused message send also names Send messages in threads for threads, matching the operation error
    - The `rest.rejected` Warn for a refused unban names Ban members and no longer asks to move the bot's role, because Fluxer checks no role order for an unban
    - A refused `members.addRole` or `members.removeRole` logs a hint that names Manage roles and a bot role above the role, instead of a role above the member's
    - A webhook refused when it reads, edits or deletes a message it did not send is told to use its own message, instead of being told to grant the bot's role a permission
    - A rejected OAuth user access token also says that a closed or temporarily banned account is refused even with a fresh token
    - The `invalid_grant` hint for a code exchange names the PKCE verifier, which Fluxer also answers with that error
    - A `members.search` denied by the SDK's own ManageGuild check says the search was not sent and how to fix it
    - The presence limit hint no longer offers clearing as a way to free a community slot
    - The invalid message flags error explains what a voice message also needs
    - The malformed-answer hint names `details.responseField` only when the error has it
    - The `gateway.ignoredEventRegistered` Warn says that `messageCreate` still receives messages that mention the bot directly, with @here or with @everyone
    - The 4009 close diagnostic says the gateway received no heartbeat from the bot in time, instead of blaming a missing acknowledgement
    - Calling `waitForReady` before `start` says the supervisor is not running and to call `start` first, and a supervisor `spawn` failure covers a failed message to a running child

- 37106cd: Logs and diagnostics say more and merge fewer distinct failures:

    - When rate limits hold queued REST requests for a second, the client logs one `ratelimit.queueHeld` record with how many requests wait, why, for how long and, for route limits, the route with the most waiting requests. A global limit or a client pause after a 429 that named no limit is a Warn, and used-up route limits are a Debug. Each reason is logged at most once a minute. The new `diagnostics().rest.rateLimitHold` field shows the same summary at any moment, or null when no queued request waits for a rate limit
    - The `ratelimit.wait`, `ratelimit.deadline` and `rest.request` records of a waited-out 429 carry Fluxer's code for the limit in `fields.apiError`, which tells a limit such as `MESSAGE_CROSSPOST_RATE_LIMITED` apart from a route limit
    - OAuth clients log one `rest.request` Debug record for each request, with its method, route, status and duration, like bot clients. The record never contains the query, the form, the body or an `Authorization` value
    - Connection logs include the reason text Fluxer sends when it closes the gateway connection, such as which limit a 4008 close hit, cleaned to one line. Retrying still depends only on the close code
    - The `ScheduleOptions` type gains an optional `name`, 1 through 100 characters. A failed run's `lifecycle.taskFailed` record names it in its message and `fields.task`, and its `FailureReport` in the new `taskName`, so failures of different tasks are no longer merged into one record. The `describe()` method masks the client's credentials and credential patterns in its whole text, task name included, while `taskName` keeps the name as given. Other values fail with `ConfigurationError` for field `name`
    - A `lifecycle.cleanupFailed` record for a scheduled task names the task in its message and in `fields.task`, and one for an `onError` hook says so
    - The `LogRecord` type gains `otherErrors`, which lists the other failures and defects of the same Effect `Cause` after the one in `error`, with credentials masked. A scheduled task or handler that fails and whose cleanup then also fails shows both failures in sinks, JSON and pretty output, and `report.describe()` adds an `Also failed:` line for each. Records with a single failure are unchanged
    - Log records and `describeError` show the errors inside an `AggregateError`, such as each rejection of `Promise.any`, with the same masking as a cause. The `ErrorInfo` type gains `errors`, which holds the first 10 members, and native log records receive an `AggregateError` copy with masked members. Two aggregates with different members are no longer counted as repeats
    - The native Effect default output prints each member of an `AggregateError` with its masked name and message, its code, its cause chain and its nested members, such as the `ECONNREFUSED` behind each `fetch failed`
    - A handler that fails because Fluxer rejected a permission names the community or channel of that request in its Error record's `fields.guildId` or `fields.channelId`, since the `rest.rejected` Warn that named it is not logged separately. That Warn now carries the same field. A rejection for another community or channel than the one the failure already names is still logged as its own Warn
    - A failed `cache.onChange` listener is reported with its `CacheObserver.id` as `subscriptionId`, so two listeners that fail the same way log two Error records instead of one
    - The `collectors.failed` and `collectors.dropped` records name the collected channel in `fields.channelId`, and a reaction collector's message in `fields.messageId`. Callback and filter failures of collectors name the message and channel in their log message, so equal failures in different collectors are no longer collapsed into one record and a repeat count
    - Deduplication compares the cause chain of an error, so a failure with the same outer error and a new cause is shown at once instead of as a repeat of an earlier one. It compares masked messages, so failures that print the same after masking, such as two that differ only in a hidden credential, count as repeats
    - A supervisor that stops reports how often each collapsed record repeated since it was last shown, as the `dedupe` logging option promises for shutdown. Clients already did this, but a supervisor dropped those counts
    - The first log sink or observer failure reads `Fluxerly diagnostics output failed` and names what to check
    - In the Effect API, gateway records such as `gateway.dispatch`, `gateway.send` and gateway payload records go to the Effect logger of the fiber that runs the client, like its lifecycle records, instead of the logger it was created under
    - Command rejection and unmatched-command Debug records say that the bot will try to reply, or that the `onReject` or `onUnmatched` callback runs next, since each record is written before that happens

    Test kit records:

    - Test transport log records mask the client's token and other credentials in their message, fields and error text, as other SDK records do. They also follow log levels changed with `client.logging.configure` and the Debug categories from the `debug` setting and `FLUXERLY_DEBUG`. A caller log sink that throws or rejects on such a record is counted in `sinkFailures` and reported once, as for other records, instead of being printed raw or left as an unhandled rejection
    - A test request matcher that throws leaves a `testing.responderFailed` record naming the matcher. That record keeps the thrown error's code, cause chain and `AggregateError` members, as other log records do

- 37106cd: Credential masking covers much more. It applies to log records, `describeError`, `FailureReport.describe()`, `toJSON()` and `ApplicationError` messages. Masking covers Fluxer's credential forms and common credential names. A secret of another service under a name or in a link format it does not know may stay readable, so keep such secrets out of error messages. The docs now promise masking for recognized credentials only, and the `LoggingOptions` reference no longer says that records never contain credentials

    Newly masked in error names, messages, stacks and causes:

    - Passwords, cookies and API keys: Values after `password=`, `passwd=`, `api_key=` or a quoted key such as `"password":`, a quoted value after an unquoted key such as `password: 'x'` in an inspected object, and the value of a `Cookie` or `Set-Cookie` header. A quoted value is masked whole, with its spaces, punctuation and escaped quotes. Cookie values are masked in header lines, also when a cookie value is quoted, and in inspected or JSON headers, including a `set-cookie` array, Node's `rawHeaders`, a fetch `Headers` object and a `Map`. These used to appear in full in normal Error records
    - Headers: `Authorization`, `Proxy-Authorization` and `X-API-Key` headers are masked in every form a `Cookie` header is: Header lines, quoted values, arrays, `Map` entries and header pair lists, whatever the scheme or length of the value. Credential names ignore case, `-` and `_`, so `X-API-Key`, `api-key=` and `"x-api-key":` are masked like `api_key`. Credentials after `bearer`, `BEARER` or `basic` are masked in any letter case
    - Cookie lists: `cookies` values, such as a parsed cookie object or a list of cookie strings, and Express `signedCookies` values
    - OAuth: The OAuth code in a `URLSearchParams` value, in a parsed callback query such as Express `req.query` or `querystring.parse` output with a `state` field, and in a token exchange form body that starts with `code=`, and the PKCE `codeVerifier`. A lone `code` such as `ECONNRESET` stays readable
    - Signed links: The signature and credential of a signed upload URL, such as `X-Amz-Signature=`, without an `upload_url` label, the `hm` signature of a Fluxer attachment link, the signature of an Azure SAS link (`sig`) and of a Google V2 or CloudFront signed link (`Signature`), and any signed JSON token such as a JWT or an upload relay token. These stay hidden after the link is split into an object, a `Map` or a list of entries, such as `Object.fromEntries(url.searchParams)` or a parsed query. The date, expiry, algorithm, permissions and access ID of a signed link, such as `X-Amz-Expires`, `ex` and `is`, stay readable, and a `signature` field outside a signed link, such as an email signature, stays readable
    - Cloud keys: An AWS `secretAccessKey`, in any spelling such as `AWS_SECRET_ACCESS_KEY`, and a `privateKey` such as a service account's `private_key`. An AWS `sessionToken` was already hidden. The access key ID stays readable
    - Invite codes: The code of an Error shaped like an invite, invite codes in decoded invite audit entries, such as those from `auditLogs.fetchPage`, as the raw entry already had, an invite link with capital letters, such as `Fluxer.gg/...`, the `sourceInviteCodes` filter name and a labelled URL with several query parameters

    Masking now reaches more kinds of values:

    - A thrown or failed value that is not an Error is masked before it becomes text. Values under credential keys such as `upload_url`, `vanity_url_code` or `password`, invite codes in invite-shaped objects, header values in a `Map` and the value after a header name in Node's `rawHeaders` or a header pair list used to appear in full in normal Error records
    - An Error, a proxy or an object with its own inspection method, when it is thrown or sits inside a thrown value. Their properties, causes and what their inspection returns follow the same key policy as plain objects, so an invite code, a password or a signed upload URL there is hidden. A `URL` object inside a thrown value prints as its masked text, so an OAuth code in its query is hidden
    - JSON written into an error message or a thrown string, also inside a JSON string, follows the payload key policy: A credential key hides its whole value, objects included, an escaped key such as `"cookie"` counts as its decoded name, and an invite-shaped object hides its code. Escaped text is masked whatever quotes come before it and however deeply it is escaped
    - A credential inside escaped quotes is masked, such as a quoted password in a scheduled task name, in a thrown string quoted by an `ApplicationError` message, or in a JSON body written inside a JSON string. Readable text inside escaped quotes stays as written
    - Text printed by Node's `util.inspect`, whose keys have no quotes, such as `{ hm: 'x' }` or `[Object: null prototype] { code: 'x', state: 'x' }`, gets the same key rules as JSON text, so the `hm` of a Fluxer attachment link, an OAuth code beside `state` and an invite code are hidden there too. The whole value of a credential key is hidden when inspection splits it, such as a PEM `privateKey` written as quoted lines joined by `+`, or writes it in backticks, as it does for text with both quote kinds. Only the first part used to be hidden
    - A thrown string is masked before an `ApplicationError` message cuts it at 200 characters
    - Record facts such as `route`, `event`, `command` and `subscriptionId` are masked like other text

    Readable text stays readable:

    - Describing a thrown object no longer calls its getters, so a getter that throws or has side effects cannot change or hide the rest of the description. The same object referenced twice is shown twice instead of as a cycle
    - A list of header names such as `["Authorization", "Cookie", "X-API-Key"]`, a pair of names such as `["password", "username"]` and prose such as `Missing "Authorization", check the header` stay readable
    - A header name such as `X-Trace-ID` in a list of missing headers, prose after a header label such as `Cookie: not present`, a dotted name such as `Bot application.commands.update`, and a short numeric query code such as `?code=404` stay readable
    - Header names in a list whose key names header names, such as `missingHeaders` or `allowedHeaders`, stay readable in logs and `describeError` when they are lowercase, as `Headers` keys are. A value with digits, spaces or other punctuation after a credential header name in such a list is still hidden, and other header pair lists are masked as before
    - A credential field or header that is missing reads as missing instead of `[redacted]`: An `undefined`, `null`, empty or boolean value under a credential key, and header text such as `Authorization: missing` or `Cookie: invalid`

    Unsafe payload logging now masks:

    - Invite codes in invite audit log entries, in their target ID and code changes, `vanity_url_code` change values in any audit entry, and the code of an `INVITE_DELETE` dispatch, also in a cut off REST body
    - The signed `upload_url` of attachment upload plans, and the vanity code in the request body that sets it
    - The community invite codes of member search, in the `source_invite_code` filter that is sent and in each hit's supplemental data, also in a cut off response

    These used to appear in full in gateway and REST payload records

- 37106cd: New methods, helpers and result fields:

    - Voice notes: Message sends, replies and direct message sends can now send a voice note, an uploaded audio file that Fluxer's apps show with a player. It is unrelated to voice channel connections. Set `MessageFlags.VoiceMessage` and give the one attachment its `duration` in whole seconds and its `waveform`. The SDK refuses content, embeds, stickers, a second attachment or a missing duration or waveform before sending, as Fluxer would. Edits and webhook forwards refuse the voice flag before sending. A new upload in an edit keeps its `duration` and `waveform`. Fluxer's voice-note validation codes now have explanations in `apiError.validationErrors`
    - The new `voiceWaveform(samples, sampleRate)` helper computes a voice note's `duration` and `waveform` the way Fluxer's apps do, so the player's bars match a note recorded in Fluxer. It takes the decoded samples of one channel, in an ordinary decoded PCM scale such as floats or 16-bit integers, and the sample rate in hertz, and returns both values ready to spread into the audio attachment. The SDK decodes no audio file, so decode it first with any decoder, such as ffmpeg. Invalid samples or rates throw `HelperError` with reason `audio`. Both entry points export it
    - A new attachment's `explicitMedia: true` marks it as explicit media, next to `spoiler`, so Fluxer's apps treat it as sensitive. It works in message, reply, direct message, webhook and forum post sends, and in the files of `rest.request`. The message builder keeps an attachment's `explicitMedia`, `duration` and `waveform` when they come from getters or non-enumerable properties, as it does for the other attachment fields
    - The new `oauth.fetchAuthorization` method reads what a delegated access token authorizes: The application, the granted scopes, when the token expires and, with the `identify` scope, the user. It is in the default and Effect APIs
    - The new `threads.iterateArchived(channelId, query)` method reads a channel's archived threads across pages, as an iterator in the default API and a Stream in the Effect API. It takes the `scope` and starting `before` of `threads.fetchArchived` plus the usual `maxItems`, `maxPages` and `pageSize`, which defaults to 50 and accepts 2 through 100. It picks each next cursor itself, the last archive time or, for `joinedPrivate`, the last thread ID, delivers each thread once and keeps threads archived in the same millisecond unless more of them than a full page share it
    - The new `threads.fetchPostData` method reads the creator and first message of up to 100 forum or media posts in one request, and the new `instance.fetchBadges` method reads the names and images of community badges, such as those in `Guild.badgeIds`, by ID or one page at a time. Both are in the default and Effect APIs
    - Thread searches from `threads.search` now return `retryAfterMs` with an `indexing` result when Fluxer suggests how long to wait before searching again. The SDK still does not retry by itself
    - The default test kit has a manual clock. With `createTestClient({ clock: "manual" })` and `createTestBot({ ...bot, clock: "manual" })`, the SDK's timers run on a test clock that starts at 0 and moves only through the new `advance(ms)`, which stops at each SDK deadline on the way and waits until the work it started has settled before it moves on. Work counts as waiting for the clock only while every running handler and scheduled task awaits an SDK call, so a handler that reads a file or a database first is waited for. Under the manual clock, `say` resolves once the bot can continue only when the clock moves, such as a command awaiting `waitFor`, so the test calls `advance` next. Scheduled tasks, `waitFor` and collector timeouts, command cooldowns, cache expiry, member request timeouts, REST and presence pacing, the `keepTyping` refresh, reconnect delays and the heartbeat follow it, so a test of a ten-minute reminder no longer waits ten minutes. The default stays `"real"`. A client that owns more than one shard or uses automatic sharding cannot use the manual clock, and the native test client points to `TestClock` instead
    - A supervised child now accepts `clientOptions.sharding.refillCaches`, with the same meaning as the client option, so a child that resumes saved sessions can skip the cache refill
    - Audit-log reasons now accept text in any language, such as `Belästigung` or `規則違反`. The `X-Audit-Log-Reason` header carries the reason's UTF-8 bytes, which Fluxer decodes, and an ASCII reason is sent unchanged. Control characters, line and paragraph separators and lone surrogates still fail before dispatch, and the 1 through 512 limit counts UTF-16 code units after trimming. This applies to every audited operation, including webhook management and `client.rest.request`
    - A `query` value of `client.rest.request` can now be an array, which sends the parameter once per item in order, so `query: { tag: ["101", "102"] }` sends `tag=101&tag=102` for a route such as thread search that reads a parameter more than once. An empty array sends nothing, and each item has the same checks as a single value. Both entry points accept it

    Effect command callbacks:

    - The Effect `runBot`, `defineBot` and `createTestBot` now accept a commands prefix resolver, `onReject`, `use` middleware, `onUnmatched` and the commands `onError` that require Effect services, and add those services to their own requirements, as they already did for commands and event handlers. A prefix resolver Effect passed to `commands.create` adds its services to the router's requirements too. Bots without such callbacks keep requiring nothing, and the services are read from the context the bot runs in, so callbacks no longer need to capture them in a closure. The new `BotCommandCallbackServices` type names those requirements, also when the commands option is a union type whose members have different callbacks
    - The Effect `commands.create` now infers the services of its prefix resolver, `onReject`, `use` middleware and `onUnmatched` separately, so these callbacks may need different services, and the router requires all of them. It infers the errors of `onReject`, `use` and `onUnmatched` separately too, so they may fail with different errors. They used to have to share one service type and one error type, so mixing two failed to compile unless the union was written out, as in `commands.create<never, Database | Metrics>(...)`. Explicit type arguments keep working and still limit every callback to the errors and services named. The `PrefixCommandsOptions` type gains optional type parameters for the services of each callback, which default to its `R`, and for the errors of `onReject`, `use` and `onUnmatched`, which default to its `E`
    - The Effect `register` now infers the services and errors of a command's guards, `onReject`, cooldown store and `execute` separately, so a guard that needs `Auth` and a command that needs `Database` compile without type arguments, and the router requires both. A guard that fails with `AuthError` and a command that fails with `DbError` compile too. Explicit type arguments, as in `register<never, Auth | Database>(...)`, keep limiting every callback to the errors and services named. The `PrefixCommand` type gains six optional type parameters, for the guard, `onReject` and cooldown services, which default to its `R`, and for their errors, which default to its `E`

    Results now keep more of what Fluxer sends, as optional fields that are absent when Fluxer leaves them out:

    - Profiles from `users.fetchProfile` include the public badges as `profileBadges`, in Fluxer's display order, with their labels, images, captions and links. A badge kind this SDK version does not know is kept as Fluxer sent it. The field is absent when the instance does not send the list
    - The new `GuildMember.user` holds the member's public account as Fluxer sent it with the membership, including the account display name and avatar, from member reads, member events and the members Fluxer attaches to messages, reactions and typing. It is absent when Fluxer sent only part of the account
    - The `Guild` type now has `rulesChannelId`, `vanityUrlCode`, `nsfwLevel` and `badgeIds` from community reads and community events. The new `GuildNsfwLevels` constant names the NSFW levels, and the retired levels 1 and 2 decode as `AgeRestricted` and `Safe`, as Fluxer normalizes them
    - Crosspost sources from `messages.fetchCrosspostSource` include the source community's custom badge IDs as `guild.badgeIds` when Fluxer supplies them. Read their names and images with `instance.fetchBadges`
    - Emoji and stickers read with `emojis.fetchAll` and `stickers.fetchAll` carry the uploader's user ID as `creatorId`, so a bot with only `CreateExpressions` can tell which ones it may rename or delete. Creations, edits and the gateway's community snapshots do not include it, so an emoji or sticker from the cache can lack it. A sticker spread into `stickers.edit` keeps working, because the field is ignored there
    - Each entry in the `failed` list of `emojis.createMany` and `stickers.createMany` has `providerMessage`, Fluxer's explanation of that failure when it sent one, such as a full community or an unreadable image. It is display text localized for the bot's account, not a stable code, and never appears in SDK errors, logs or diagnostics
    - Bans from `members.fetchBans` include the banned account as `user`, with its discriminator and display name, so accounts with the same username can be told apart
    - Group conversations add `nsfw`, and direct messages and groups add `lastPinTimestamp`, from reads and from channel events
    - The `User` type adds the account-wide reply mention preference as `mentionFlags`, wherever the SDK returns a `User`. A value this SDK version does not know is left out instead of failing the read
    - Webhook reads, lists and creation by the bot add the creator as `creator`. Reads with the webhook token leave it out
    - Reaction user pages add each account's `displayName`, `discriminator`, `avatar`, `avatarColor`, `isSystem`, `flags` and `mentionFlags`
    - Invites add the community's `icon`, `features` and `badgeIds`, and the creator's account as `inviter`
    - Discovery results add `badgeIds`
    - The `directMessageRecipientAdd` and `directMessageRecipientRemove` events add the account as `user`
    - OAuth identities from `fetchIdentity` add `flags`, `avatarColor`, `isBot` and `isSystem`
    - The `GuildVoiceChannel` type now declares `topic` and `lastPinTimestamp`, which voice channels already carried

    A message author, mention or referenced user with an unknown `mention_flags` value no longer fails the whole message read, and a community member with one no longer fails the member read or event. Its `mentionFlags` is left out instead, and a member's cleared override stays `null`. A user snapshot with missing fields leaves the new `user`, `creator` or `inviter` absent and does not fail the read. The docs now name the Fluxer fields the SDK leaves out on purpose and why

- 37106cd: Voice notes in more places:

    - A forum or media post's first message can now be a voice note. Set `MessageFlags.VoiceMessage` on the message passed to `threads.createPost`, with one audio attachment that has `duration` and `waveform`, under the same rules as `messages.send`
    - Webhook sends and webhook replies now accept voice notes. Webhook files always go as multipart, where Fluxer reads a waveform of at most 256 characters, so a longer waveform fails locally on `attachments[].waveform` with reason `input`. A `voiceWaveform` result fits for audio up to 19.2 seconds. Webhook forwards still refuse `MessageFlags.VoiceMessage`
    - A webhook send with `MessageFlags.VoiceMessage` and content now fails on `content`, as `messages.send` does, instead of on `flags`

- 37106cd: Voice notes and webhook edits:

    - `voiceWaveform` takes an optional third argument, `{ maxPoints }`, an integer from 1 through 256. With `{ maxPoints: 192 }` the waveform fits a webhook send or reply for audio of any length. Without it, the result keeps Fluxer's 256 points as before. Other options fail with `HelperError` and reason `limit`. Both entry points export the new `VoiceWaveformOptions` type
    - The comments of `WebhookMessageEdit.flags` and `WebhookClient.editMessage` now say that supplied flags, including 0, also clear `MessageFlags.VoiceMessage`, so an edit through the webhook that omits `flags` keeps a voice note

- 37106cd: Typed raw gateway events and Gateway Error frames:

    - Each `raw` event now has `documented`, which is true when Fluxer's documentation at the SDK's reviewed Fluxer commit describes its dispatch type. After checking it, comparing `t` with a dispatch type such as `"MESSAGE_CREATE"` gives `d` that type's documented payload with Fluxer's own field names, such as `channel_id` and `referenced_message`, so a misspelled field fails to compile. A dispatch type the documentation does not describe still arrives, with `documented: false` and an unknown `d`. The types check nothing at runtime, and `d` is still the body Fluxer sent. Existing `raw` handlers keep compiling, since every raw event is still a `RawDispatch`
    - The new `GatewayDispatchPayloads` type maps each documented dispatch type to its payload, and `GatewayPayloadObjects` holds the objects those payloads carry, keyed by the address of their documentation, such as `"/http-api/messages/#message-object"`. `RawDispatchEvent`, `DocumentedRawDispatch` and `UndocumentedRawDispatch` name the forms of the raw event. The types are generated from the gateway and HTTP API documentation at the pinned Fluxer commit
    - The new `gatewayError` event delivers opcode 12 Gateway Error frames as `{ shardId, d: { code, message } }`. Fluxer sends one when it refuses a voice join the session asked for, such as with `VOICE_CHANNEL_FULL`, so a refused join sent through `client.gateway.send` is now visible without a custom WebSocket transport. The frame is not a dispatch: It never reaches `raw`, has no sequence, is not replayed by Resume and is never suppressed by `gateway.ignoredEvents`. Each frame is logged with the new code `gateway.gatewayError`, at Debug while a subscription receives it and at Warn otherwise. Such frames used to be ignored as an unknown opcode
    - The test clients of both entry points have `emitGatewayError(data, options)`, which delivers a Gateway Error frame to a connected shard, shard 0 by default, so a bot's handling of a refused voice join can be tested offline

- 37106cd: Typed raw REST requests:

    - The new `client.rest.call(route, input)` method sends a request to a route of Fluxer's API with types checked at compile time, such as `client.rest.call("POST /channels/{channel_id}/messages", { params: { channel_id }, body: { content: "Hello" } })`. The route is written as its method and path template the way Fluxer's documentation writes it, `params`, `query` and `body` take Fluxer's official field names, and the response body has the route's type. A misspelled or missing required field, a wrong field type or a route that is not listed fails to compile. A repeated query parameter takes an array, and the message routes also take `files`. It is in the default and Effect APIs
    - The types cover the 134 routes that accept a bot token in Fluxer's API description at the Fluxer commit the SDK pins, generated with Fluxer's names and a few reviewed corrections that cite Fluxer's source, such as a thread's channel type, the always present thread fields, query parameters that Fluxer reads as numbers or booleans and `GET /gateway/bot`, which the description lists without its bot token. The new `RestRoutes` type lists them, each with a link to its section of Fluxer's documentation. `RestRoute`, `RestRouteInput`, `RestRouteResponse`, `RestRouteOptions`, `RestCallInput` and `RestCallArguments` name the parts of a call
    - A typed call sends through the same queue, rate limits, retries, deadline, logging and `RestRequestError` failures as `client.rest.request`, with operation `rest.request`. A missing, extra or empty path parameter fails with reason `input` before anything is sent. The response is not checked at runtime, and `client.rest.request` remains for routes and fields newer than the pinned description
    - With `files`, `client.rest.request` and `client.rest.call` now accept `body.attachments`. Entries for existing attachments are sent first, so a message edit that adds a file can keep the message's attachments, which Fluxer otherwise replaces with the new files. An entry whose `id` is a file's index may add that file's `title` or `description`. Such a body used to fail with reason `input`

### Patch Changes

- 37106cd: Documentation corrections:

    - Messages: Message sends and replies accept `MessageFlags.VoiceMessage` for a voice note. Flags in an edit of the bot's own message replace Fluxer's sendable set, so they also clear `MessageFlags.VoiceMessage` on a voice note, and an edit cannot set it again. On another author's message, Fluxer changes only `SuppressEmbeds`. New uploads in an edit accept `duration` and `waveform`. Received attachment and embed media flags are explained. Cached channels and direct messages keep `lastMessageId` from when they were observed, since sending does not update it
    - API reference: Corrections cover reaction moderation permissions, search scope, sort order, media and extension filters, nonce scope, forum webhook retries, own-nickname permissions, webhook destinations, locked threads, malformed events, overflow and concurrency defaults, startup budgets, supervisor startup and process splits, Resume replay and test wait deadlines
    - Rate limits: The client's rate-limit notes describe route, unidentified and supervisor-shared pauses as they work
    - Runtime: The `drainMs` option of `runBot` says the drain covers only running work and recommends a stop timeout of about 30 seconds, as the deployment guide does. The `gateway.send` reference says a session loaded from a session store after a restart starts with an empty send history. Client shutdown docs say that a kept client or failure report still holds the token string used to mask logs
    - Threads: A thread search that waits for Fluxer's index says to try again after a few seconds, and `threadMembersUpdate` says that it leaves out the presence Fluxer sends with joined members
    - Errors: The `errors.isRetryable` reference says a retryable failure from `run` needs a new client, and the codes reference explains the two meanings of `supervisor.spawn`
    - Testing and commands: The testing guide names `commands.memoryCooldowns()`, argument schemas say which keys throw, and the Effect `keepTyping` says which Clock times its refresh
    - Permissions: The Permissions overview gives the write range, 0n through 2^63-1, beside the unsigned 64-bit range that reads and checks accept
    - OAuth: The OAuth client overviews name `fetchGuilds` and `fetchConnections` for the user's communities and connections, and `authorizationUrl` says that Fluxer's `prompt` parameter is not supported
    - Agent guide: The packaged agent guide says that the Effect API's `setup` gets only the client, and that a test bot's `say()` includes sends a `rest.respond` fixture rejected
    - Raw requests: The `client.rest.request` reference and the raw requests guide say that `logging.unsafe` prints masked request and response bodies for the `rest` category. They used to say that logs never contain a body
    - Messages: The `Message` reference no longer says that every explicit null is kept. The `embeds`, `attachments` and `stickers` arrays are empty when Fluxer sent null, and a member of an attachment or embed that Fluxer sent as null is left out
    - Field names: Members whose name differs from Fluxer's field name in more than case, such as `User.displayName`, `Message.createdAt`, `Message.mentionRoleIds`, `DiscoveryGuild.categoryId` and the thread `autoArchiveMinutes`, now name Fluxer's field, such as `global_name`, `timestamp`, `mention_roles`, `category_type` and `thread_metadata.auto_archive_duration`, so a search for Fluxer's name finds them
    - Left-out fields: The references now say which fields Fluxer sends that a result leaves out, why, and how to read them with a raw request or the `raw` event: Emoji and sticker `nsfw`, the message search `cursor` and full search channels, the OAuth user information `sub`, the profile `guild_member`, the reaction `session_id`, the thread member `muted` and `mute_config` and the message `call`
    - Invites: The `InviteCreate` reference says that the SDK's defaults, a lifetime of 86,400 seconds and `unique: true`, differ from Fluxer's own, no expiry and `unique: false`, and that `maxAgeSeconds: 0` and `unique: false` give Fluxer's behavior
    - Voice states: The `isE2eeCapable` reference and the communities and permissions guide no longer call the flag end-to-end encrypted voice. It marks a client that supports Fluxer's encrypted call media, and Fluxer's server issues that key, so it is not end-to-end encryption

- 37106cd: Fixes:

    - The `oauth.revoke` method without `tokenTypeHint` now sends the `refresh_token` hint. Fluxer looks up refresh tokens only for that hint and then falls back to access tokens, so a refresh token revoked without a hint used to stay valid while the call succeeded. A revoke also ends every access and refresh token of the same user and application, which the method's documentation now says
    - A connection reset while reading an OAuth response body now fails with `OAuthOperationError` reason `network` and outcome `unknown`, keeping the received status, instead of an `SdkDefect` from cancelling the already failed stream. A rejected reply whose body breaks keeps reason `rejected` and its status
    - Instance discovery has the same fix: A body reset fails with `ConnectionError` reason `network`, and a rate-limited discovery whose body breaks returns `RateLimitError` and holds later discovery for its `Retry-After`, which it used to skip. When Fluxer rate-limits instance discovery during startup with a wait, startup waits at least that long and tries again without using up `connection.maxStartupAttempts`, until the startup deadline, and no further discovery request is sent during the wait
    - A rate-limited signed upload part now reports the longer wait of its `Retry-After` header and its body in `retryAfterMs`, including a header given as an HTTP date. Storage or a proxy that answered with only the header used to leave `retryAfterMs` null, or shorter than the wait it asked for
    - Calls to `gateway.send` now fail with reason `reserved` for opcode 12, Gateway Error, which only Fluxer sends, and for opcode 5, Voice Server Ping, which Fluxer reserves. Fluxer used to close the connection with 4001 after such a send, which stopped the client
    - Webhook sends now keep message fields that come from getters or non-enumerable properties, as `messages.send` does. Such a `content`, `flags` or `allowedMentions` used to be dropped before sending
    - A webhook avatar now accepts an image data URI with media type parameters, such as `data:image/png;charset=utf-8;base64,...`, like the community and user image fields, and refuses a badly padded Base64 body
    - An embed image or thumbnail that references an upload with two dots in a row, such as `plot..png`, or a Windows device name such as `CON.png`, now fails with reason `input` before any upload. Fluxer renames such files, so the reference failed after the upload
    - A supervisor child's `diagnostics` is now null once its IPC channel closes, as documented, instead of keeping its last snapshot
    - A user update skipped as malformed now also clears cached direct messages, whose recipients it could have changed
    - The test gateway now sends a `GUILD_CREATE`, `GUILD_UPDATE` or `GUILD_DELETE` payload without a `guild_id` to the shard its `id` routes to, as Fluxer does, instead of to shard 0
    - The `MessageBuilder` methods `addEmbeds`, `addAttachments` and `addStickers` now declare their arguments as a plain rest tuple, so the reference shows that they take one or more values. Calls compile as before
    - A channel whose content-warning level this SDK version does not name, such as 2, no longer fails the whole read with reason `response`. Channel reads, channel lists, community snapshots and channel events now accept any 32-bit integer and return it unchanged in `contentWarningLevel`

- 37106cd: The wording of a few log and error texts was tidied, with no change to any code, reason or field:

    - The `ratelimit.wait`, `ratelimit.queueHeld` and `commands.unmatched` descriptions on the codes page start the sentence after a colon with a capital letter or no longer use a colon before a value
    - The `gateway.send` input error for data that is not a JSON value uses two sentences instead of a semicolon

- 37106cd: Errors, masking and the test kit:

    - Masking now hides a PKCE `code_verifier` and a `set_cookie` value written in text, such as `code_verifier=…` in a form body, `codeVerifier: '…'` or `SET_COOKIE=…`, in every separator and letter case. Payload keys of those names were already hidden
    - The `EventOverflowError` hint and the `events.overflow` codes no longer suggest an `overflow` option for `client.subscribe`, which refuses it. To drop events instead of stopping, they now point to a handler registered with `client.on` and its `overflow` setting
    - The codes reference says that `details.responseField` names the failing field or check when the SDK identifies one, since some response failures have none
    - The test clients now refuse `logging: []` with `ConfigurationError`, as `createClient` does. They used to accept it
    - The packaged agent guide says that local work returns plain values in the default API, and points native Effect applications to their own section

- 37106cd: Message and thread fixes:

    - The `threads.iterateArchived` method no longer skips a thread archived in the same millisecond as others when `maxItems` leaves fewer threads to read than a page holds. Each later page of the `public` and `private` scopes now asks for a full page, so the last request can return up to `pageSize` minus one threads that the traversal does not deliver. The `joinedPrivate` scope still asks only for the threads that remain
    - Message flags with a fraction or a bit above 32, such as `8192.5`, now fail locally on `flags` when `MessageFlags.VoiceMessage` is set. They used to pass, because removing the voice-note bit dropped the invalid part
    - The `voiceWaveform` reference now decodes with `ffmpeg -i note.ogg -af 'pan=mono|c0=c0' -f f32le -`, which keeps only the first channel as Fluxer's apps read it. The earlier `-ac 1` mixed the channels. It also says that exact parity needs the same first-channel samples at the same sample rate, and that ordinary decoded PCM scales work
    - The flags references say that an edit of the bot's own message replaces its sendable flags and clears `MessageFlags.VoiceMessage`, while on another author's message Fluxer requires Manage Messages in a community and changes only `SuppressEmbeds`

- 37106cd: OAuth redirect URIs:

    - The `redirectUri` of `authorizationUrl` and `exchangeCode` now follows Fluxer at each step. The SDK removes U+000C and U+202E and trims surrounding whitespace, as Fluxer does, and sends that text in the authorization URL, which Fluxer compares exactly with the registered redirect URIs. The code exchange sends the URL's standard form, such as `https://example.test/` for `https://example.test`, because Fluxer stores that form with the code and compares the exchange with it. An exchange for a redirect URI registered without its standard form used to fail with `invalid_grant` after a successful consent
    - A redirect URI whose standard form is longer than 256 UTF-16 code units now fails locally, since no exchange could match it
    - HTTP redirect URIs for an IP address, such as `http://192.168.1.20:8080/callback` on a local network, are now accepted, as Fluxer registers them. HTTP still needs a loopback host or an IP address

- 37106cd: Rate-limit and startup fixes:

    - Automatic sharding and a supervisor's `totalShards: "auto"` now wait out a rate-limited instance discovery or community page when the wait ends before the startup deadline, then read the same page again. The wait counts toward the deadline and is not a startup attempt, and shutdown stops it. A longer or unknown wait still fails with `RateLimitError`. Startup used to fail at once with `RateLimitError`
    - A global pause relayed by a supervisor from another child now fails a queued request at once with `retryAfterMs` when the pause outlasts the request's deadline. The request used to wait out its deadline and time out without the wait
    - The `ratelimit.queueHeld` log now reports a global or client pause that starts while a route hold is already reported, and reports a hold while every request slot is busy. Each reason is still logged at most once a minute
    - The `diagnostics()` references say that a rate-limit hold may name a method and route template with IDs replaced, and that the report has no raw request path

- 37106cd: Masking hides more credentials written into error and log text:

    - A cookie list in an assignment, such as `cookies=sid=…; refresh=…`, `Cookie=…` or `set_cookie=…`, is now hidden whole. Only its first cookie used to be hidden. A quoted cookie value, an `Expires` date and a `Set-Cookie` array joined into text with commas are hidden with it, while a query after the list, such as `&state=…`, and the text after it stay readable
    - A cookie list in an assignment stays hidden when an earlier cookie holds `&`, `'`, `}` or a backtick, which cookie names and values allow. Such a character used to end the hidden part and leave later cookies readable
    - The `verifier` of an `oauth.createPkce()` result is now hidden in error causes, log records and payloads, also when written into text as `verifier=…`. Its `challenge` stays readable

- 37106cd: Rate-limit recovery and wording:

    - After a 429 that named no limit, such as one from a proxy, only an API request now probes whether the limit has passed. A signed upload PUT to a storage host still waits for the pause, but its answer no longer releases every waiting API request at once or resets the growing pause
    - The `ratelimit.queueHeld` record for a global or client pause names the longest known wait of the held requests in its own sentence, since one request's route limit can outlast the pause itself
    - Rate-limit hints and messages no longer say that Fluxer refused the request, because the 429 can come from a storage host or a proxy. They now read, for example, `The request was rate-limited. Wait at least 5000 ms before retrying`, and the upload hint still names a new stream or the file as bytes

- 37106cd: Projects from `fluxerly init` changed. Existing projects are not changed:

    - New projects include a `dev` script, `node --watch --env-file-if-exists=.env bot.js`, or `bot.ts` for the TypeScript and Effect templates. It restarts the bot after each saved change. Each restart stops the running bot as Ctrl+C does, which ends its Fluxer session before the next one starts
    - New projects stop a test that never settles. The generated test script runs `node --test --test-timeout=30000 --test-force-exit`, because Node.js has no default test timeout and a timed-out test otherwise keeps the process running. The generated JavaScript and TypeScript tests also check `failures()` before the reply, so a command that throws shows its own error instead of only `SuppressedError`
    - The `fluxerly init` command now adds `.env` or `node_modules` to an existing `.gitignore` when a later negation such as `!.env`, `!\.env` or `!*` would re-include it, or when the rule is written with a leading space, which Git treats as another pattern. A negation of another path, such as `!.env.example`, adds nothing
    - The refresh command in a new project's `AGENTS.md` now uses the project's package manager, such as `pnpm exec fluxerly agents` for a project made with pnpm. A new project has no lockfile yet, so the command follows the package manager that ran `fluxerly init`. It used to be `npx --no fluxerly agents` in every project without a pnpm or Bun lockfile

## 1000.0.0

### Major Changes

- 5e98527: Require Effect 4.1.0 or newer. The `effect` peer range is now `^4.1.0`, so every supported Effect release reports combined failures the same way.
  Since Effect 4.0.6, an expected failure that occurs together with a defect, such as a cleanup fault, is reported as a defect that keeps the failure's value. In the default API, such an `SdkDefect` lists the original error as a `Defect` reason instead of a `Failure` reason, while its cause, message and code still come from the actual fault, such as the cleanup failure. In the native API, the Cause holds the original error as a `Die` next to the cleanup defect, so `catchTag` no longer recovers from it. The original error is still the public one, such as `MessageOperationError` or `ConnectionError`, never an internal REST or gateway failure

    Migration: Update Effect to 4.1.0 or a later Effect 4 release. Code that read the `Failure` reason of an `SdkDefect` to find the original error should also look at its `Defect` reasons

- 2c9dfde: Breaking change for code that builds `ShardState` objects by hand, such as test doubles of `client.shards`: The new `sessionEpoch` field is required. Add `sessionEpoch: 0` to such objects. The same applies to code that builds `EventContext` objects by hand, such as tests that call handlers or middleware directly, which must now set `sessionEpoch` and `receipt`, and to code that builds `BotEventContext` objects by hand to call `runBot` handlers directly, which must now set `context`
- 321d8bb: Breaking changes in `commands.parseQuoted`: A single quote is now an apostrophe unless it starts a word, and its rejections carry the command `name`. Double quotes and backslash escapes are unchanged, and the rejections for an unclosed quote and a trailing backslash change only as described below. A single quote opens a quoted span only at the start of the text, after whitespace or directly after a span that just closed. Inside a single-quoted span, a single quote ends the span unless the next character is a letter or digit, so the end of the text, whitespace, quotes and punctuation all end it. Every other single quote is literal.

    Inputs that now parse differently, shown as the words each gives (arguments after `!say `):

    - `don't` and `it's Ada's`: Now `don't`, then `it's` and `Ada's`. Before, the apostrophe opened a span, so `don't` was rejected as an unclosed single quote and `it's Ada's` gave the one word `its Adas`
    - `a'b c'` and `key='a b'`: Now `a'b` with `c'`, and `key='a` with `b'`. Before, `ab c` and `key=a b`
    - `a''b`, `a'b'c` and `a'`: Now unchanged as `a''b`, `a'b'c` and `a'`. Before, `ab`, `abc` and an unclosed single quote
    - `'it's fine'`, `'don't'` and `'x'y'`: Now `it's fine`, `don't` and `x'y`. Before, all three were rejected as an unclosed single quote
    - `'the dogs' bowl'`: Now `the dogs` and `bowl'`. Before, rejected as an unclosed single quote
    - `'a'b`, `'a b'c`, `''a`, `'a'1` and `'日本'語`: Now rejected as an unclosed single quote, because the second quote is followed by a letter or digit and so stays inside the span. Before, `ab`, `a bc`, `a`, `a1` and `日本語`
    - `a' 'b` and `x'y 'z`: Now rejected as an unclosed single quote, because the first apostrophe no longer opens a span and the later quote does. Before, `a b` and `xy z`

    Inputs that parse as before include `'Yes', 'No'` (`Yes,` and `No`), `'a'.`, `'a'-b`, `'a' 'b'`, `'a''b'` (`ab`), `don\'t` and every input without a single quote.

    Rejections that `commands.parseQuoted` returns for an unclosed quote and a trailing backslash now also carry `name`, the command name read before the mistake, so a reply can say which command it was for. A parse and a rejection can therefore both carry `name`, and a caller that told them apart with `"name" in result` must use `"reason" in result` instead.

    The `reason` of a `commands.parseQuoted` rejection for an unclosed single quote now explains the common cause when the open span held a single quote that a letter or digit followed, as in `'a'b`. The text then also says that a single quote before a letter or digit may have been meant to close the span, and suggests a space after that quote or double quotes. The `reason` for a single quote without that cause, for a double quote and for a trailing backslash is unchanged, and the rejection keeps its `name`. Code that compared `reason` with the exact text of the first form must match the new text, or the shared start `A single quote was opened but never closed`.

    To migrate, remove workarounds such as `don\'t`, which still works but is no longer needed. Wrap values that follow text in double quotes, such as `key="a b"`, and end a single-quoted span before whitespace or punctuation, not before a letter or digit, or use double quotes, which may touch text, such as `"a"b`. A word that begins with an apostrophe, such as `'twas`, still opens a span, so write it as `\'twas`.

- 0209093: Public type names no longer carry `Default` or `Native` prefixes, and the per-resource request option types become `RequestOptions` and `AuditedRequestOptions`

    Each entry point exports a type that differs between the APIs under one name with its own shape, as `Client` already did. In `@neontechspace/fluxerly`, `RequestOptions` has `signal` and `timeoutMs`, and in `@neontechspace/fluxerly/effect` it has `timeoutMs`. `AuditedRequestOptions` adds `auditReason` in both. Notes that the removed option types carried, such as the per-page deadline of `messages.iterateSearch`, now sit on the methods that use them. The `reply` helpers of default command and event contexts take `Omit<RequestOptions, "signal">`, because they apply the handler's signal. Runtime behavior is unchanged

    Migration:

    | Entry point | Old name                                                                                                                                                                                                                                                                               | New name                                    |
    | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
    | Both        | `ChannelOperationOptions`, `GuildOperationOptions`, `MessageOperationOptions`, `SendOptions`, `UserOperationOptions`, `CountOperationOptions`, `BotApplicationOperationOptions`, `MessageSearchOptions`, `AttachmentRefreshOptions`, `OAuthOperationOptions`, `InstanceResolveOptions` | `RequestOptions`                            |
    | Both        | `ChannelAuditOperationOptions`, `GuildAuditOperationOptions`, `MessageAuditOperationOptions`, `ModerationOptions`, `WebhookOperationOptions`                                                                                                                                           | `AuditedRequestOptions`                     |
    | Default     | `Default` plus any name in the two rows above                                                                                                                                                                                                                                          | `RequestOptions` or `AuditedRequestOptions` |
    | Default     | `Default<Name>`, such as `DefaultCanManageOptions`, `DefaultCollectorOptions`, `DefaultRestRequest`, `DefaultPrefixCommandContext`, `DefaultSupervisor`, `DefaultGuards` or `DefaultCommands`                                                                                          | `<Name>`                                    |
    | Effect      | `Native<Name>`, such as `NativePrefixCommandContext`, `NativeSupervisor`, `NativeGuards`, `NativeCommands` or `NativeCommandRequirements`                                                                                                                                              | `<Name>`                                    |

    In the default entry point, names such as `CanManageOptions`, `CollectorOptions`, `PrefixCommandsOptions`, `SupervisorChildOptions` and `RestRequest` now name the default shape, which includes `signal` where the old `Default` type did. The Effect entry point no longer exports the default-API `PrefixCommandsOptions` and `SupervisorChildOptions` shapes, and those names now refer to its own

- 7733b23: Make request errors say what to change. Rejections carry a `hint` for missing permissions or access, naming what a message send or a moderation action needs, unknown IDs, rejected tokens, invalid form fields, refused direct messages, two-factor requirements, slowmode, resource limits and temporary Fluxer failures, with a fallback by HTTP status for 401, 403 and 404.
  A rejected credential gets a hint for the credential the request sent: The webhook ID and token for a webhook client, the OAuth client ID and secret for an `invalid_client` error or a 401 from a code exchange, refresh, revocation or introspection, and the user's access token for a 401 from `fetchIdentity`, `fetchGuilds` or `fetchConnections`.
  Operation error messages lead with the failed operation and Fluxer's answer, for example `Message send failed: Fluxer reports that the bot lacks a required permission (MISSING_PERMISSIONS, HTTP 403)`, and explanations name Fluxer instead of "the provider"

    Keep Fluxer error codes that this SDK version does not describe yet. An uppercase code of up to 64 characters is recorded as `details.providerCode` and named in the message while `apiError` stays `null`, and an unrecognized validation code stays in `apiError.validationErrors` with its field path and a generic explanation. `OAuthOperationError` and `MessageCleanupError` keep unrecognized codes the same way.
    A response that does not match the expected shape names the failing field or check, such as `type` or `channelMismatch`, in `details.responseField` and logs a `rest.responseRejected` Warn. A message cleanup that fails in a history read or batch request copies that step's `details.responseField`. A `client.rest.request` route has no expected shape, so its unusable response is only returned in the Result.
    The `members.fetchCanManage` and `permissions.fetch` checks keep these facts and the failed step's error as `cause` when they report a failure under their own operation name.
    `OperationErrorOptions` and the `MessageError` and `MessageCleanupError` constructors accept `providerCode` and `responseField`, and the `OAuthOperationError` constructor accepts `providerCode`

    Log HTTP 401 and 403 rejections as a `rest.rejected` Warn with the Fluxer code and hint, even when the application handles the Result. When an event handler or command fails with the rejection and no `onError` hook receives the failure, the handler's failure record reports it instead, so one failed reply is logged once. Webhook clients and OAuth clients accept the same `logging` option as a client, so their rejected webhook tokens and OAuth client credentials are logged the same way. A rejected OAuth user access token concerns one user and is only returned. Like other Warn records, identical repeats within one minute are printed once by default, so a rejection that keeps happening shows about once a minute with a repeat count. Other client rejections are logged at Debug, and `rest.request` Debug records carry the Fluxer code in `fields.apiError`

    A `ConfigurationError` thrown by the default `createClient` or `runBot` points at the caller's line

    Migration: `ApiValidationErrorDetail.providerCode` is now `ApiValidationCode | (string & {})`, so code that assigns it to an `ApiValidationCode` must narrow it first.
    Operation error message text changed, so match on `code`, `reason` and `apiError` rather than on messages

- abb5d3f: The coding agent guide moved from `consumer/AGENTS.md` to `agents/AGENTS.md` in the installed package. An application's `AGENTS.md` section from an earlier `fluxerly agents` run points at the old path, so run `npx --no fluxerly agents`, `pnpm exec fluxerly agents` or `bunx --no-install fluxerly agents` again after updating

    The README now links the documentation's `llms.txt` for agents that read web pages, and its Effect section describes the accepted Effect 4 range instead of an exact version

- abb5d3f: Add `ChannelType.Announcement` (5), `GuildAnnouncementChannel`, `GuildTextChannelBase` and `AnnouncementChannelCreate` to both APIs. Announcement channels now decode into their own shape instead of `GuildUnknownChannel`, so exhaustive channel-type switches need an announcement case

    Allow `ChannelEdit.type` to convert between text (0) and announcement (5), including a type-only patch. A text channel that follows an announcement channel cannot become one. Delete its follower webhooks first. Conversion to text queues asynchronous follower webhook removal, and a `guildChannelUpdate` event replaces the cached channel with its new type

- 66e4f2b: Audit-log reads and `guildAuditLogEntryCreate` events no longer fail on an audit action this SDK version does not name. `AuditLogEntry.actionType` is now a `number` that keeps any action Fluxer records, including ones added later, so compare it with `AuditLogActions` values. Previously one such entry rejected its whole audit-log page and made the gateway event malformed. `AuditLogActions` gains `ThreadCreate` (110), `ThreadUpdate` (111) and `ThreadDelete` (112), which also work as `actionType` filters
- 7733b23: Ban durations are milliseconds, like member timeouts, command cooldowns and the `duration` command argument. The `BanInput` fields are now `durationMs`, 0 for a permanent ban or 60,000 through 63,072,000,000 for a temporary one, and `deleteMessagesMs`, 0 through 604,800,000. Both must be whole seconds and are sent to Fluxer in seconds. A rejected ban input names the failing field, such as `input.durationMs`, and states its whole-second range

    Audit-log entries report the message deletion of a member ban in milliseconds too, so the `AuditLogOptions` field `deleteMessageSeconds` is now `deleteMessagesMs`, in both API styles and in `guildAuditLogEntryCreate` events

    A `duration` command argument accepts `wholeSeconds: true`, which rejects a value with a millisecond part such as `1m500ms` and adds "in whole seconds" to the rejection reply. With `wholeSeconds: true`, `min: 60_000` and `max: 63_072_000_000`, the argument's value can be passed to `durationMs` unchanged, and a moderator's out-of-range value gets the usage reply instead of a failed ban

    Migration:

    - Replace `durationSeconds: n` with `durationMs: n * 1000` and `deleteMessageSeconds: n` with `deleteMessagesMs: n * 1000` in ban input
    - Replace `options.deleteMessageSeconds` with `options.deleteMessagesMs` on audit-log entries, and divide by 1000 where seconds are still needed

- 7733b23: The command argument types that pick from a fixed list are renamed to `userChoice`, `channelChoice` and `roleChoice`, next to `choice`, so the names `user`, `channel` and `role` no longer suggest a lookup in the message's community. They still select one of up to 100 `candidates` given at registration.
  The old names now fail registration with `ConfigurationError`, whose hint names `{ type: "id", mention }` for any ID or mention, `{ type: "member" }` for a member of the message's community when the old type was `user`, and the new list form

    Migration: Replace `type: "user"`, `"channel"` and `"role"` with `"userChoice"`, `"channelChoice"` and `"roleChoice"` in argument schemas, and in code that reads `CommandArgumentMetadata.type`

- 07d2b9d: A prefix command parser can now explain why it declined a message. The `commands.parseQuoted` parser now returns a new `PrefixCommandParseRejection` with a fixed `reason` for a quote that never closes or a backslash at the end, where it used to return `undefined` and give no hint, and a custom `parse` function can return the same `{ reason }` shape. The router's `onUnmatched` callback, which already handles unknown names and groups typed without a subcommand, receives the reason on `CommandParserRejected` in both entry points, and the Debug `commands.unmatched` record includes it. The router still sends no reply by itself, so a bot decides whether to turn the reason into one. A rejection may also carry `name` in command-name syntax. A rejection with an empty or non-text `reason`, an invalid `name` or other keys is reported like any malformed parser result. The commands guide now explains how to opt in to the quoted parser and how to reply to unmatched messages. A direct caller of `commands.parseQuoted` that tests the result for truthiness or reads `args` must now rule out a rejection first, such as with `"reason" in result`, because only a rejection has `reason` and a parse has `name`, `args` and `rawArgs`
- 7733b23: Rename client members so each name states what it does and each concept uses one word across both entry points.
  Deleting a bot's own history now requires an explicit `{ confirm: true }` option, checked by TypeScript and again at runtime, and a missing confirmation fails with reason `input` before any request.
  Subscriptions, collectors and state observers all end with `close()`, and a collector's `result()` returns its final collection.
  `MessageError` reports `outcome` with the same `notDispatched`, `rejected` and `unknown` values as other operation errors, so an API rejection is now distinguishable from a send that never started

    Migration:

    - Replace `guilds.deleteMine(guildId)` with `guilds.deleteOwnMessages(guildId, { confirm: true })`, and `messages.deleteMine(channelId)` with `messages.deleteOwnMessages(channelId, { confirm: true })`. The required `confirm` option joins the existing timeout and signal options. The operation IDs change from `guilds.deleteMine` and `deleteMine` to `guilds.deleteOwnMessages` and `deleteOwnMessages`
    - Call `members.ban`, `members.unban` and `members.fetchBans` instead of `guilds.ban`, `guilds.unban` and `guilds.fetchBans`, with the same parameter order. Their operation IDs change from `guilds.ban`, `guilds.unban` and `guilds.fetchBans` to `members.ban`, `members.unban` and `members.fetchBans`
    - Rename `invites.fetchChannel` and `invites.fetchGuild` to `invites.fetchForChannel` and `invites.fetchForGuild`, and `webhooks.fetchChannel` and `webhooks.fetchGuild` to `webhooks.fetchForChannel` and `webhooks.fetchForGuild`. Their operation IDs change to the same new names, so code matching `error.operation` on `invites.fetchChannel`, `invites.fetchGuild`, `webhooks.fetchChannel` or `webhooks.fetchGuild` needs updating
    - Replace `application.fetchCurrent()` with `application.fetch()`. The operation ID changes from `application.fetchCurrent` to `application.fetch`
    - Replace `members.fetchHierarchyCheck(target)` with `members.fetchCanManage(target)`. The operation ID changes from `members.fetchHierarchyCheck` to `members.fetchCanManage`
    - Replace `members.setMute(target, true)` with `members.setMute(target, { muted: true })`, and `members.setDeaf(target, true)` with `members.setDeaf(target, { deafened: true })`. The exported `VoiceMuteInput` and `VoiceDeafenInput` types describe these inputs
    - Call `close()` instead of `subscription.unsubscribe()` on subscriptions, and instead of `collector.stop()` on message and reaction collectors, in both entry points
    - Call a collector's `result()` instead of its `waitForClose()`. The operation IDs change from `collector.waitForClose` and `reactionCollector.waitForClose` to `collector.result` and `reactionCollector.result`
    - The default `client.observeState(listener)` returns a `StateObserver` instead of a function. Call `observer.close()` where the returned function was called
    - A malformed target passed to `client.messages.get` throws `MessageOperationError` with operation `messages.get` instead of `get`, matching `users.get` and `channels.get`, and an `SdkDefect` from that lookup also names `messages.get`. Code that compared a lookup failure's `operation` with `"get"` compares it with `"messages.get"` instead
    - Replace `client.events(event)` with `client.subscribe(event)`, which no longer shares a name with the `runBot` events option. The operation ID changes from `events` to `subscribe`
    - Read `MessageError.outcome` instead of `MessageError.delivery`. Replace `"notSent"` checks with `outcome !== "unknown"`, or distinguish `"notDispatched"` from `"rejected"`, and pass `outcome` instead of `delivery` when constructing the error

- 6eaecbf: Expand received message context with immutable partial-user metadata, non-notifying referenced users, explicit-emoji classifications and one resolved reply level without hidden requests. The `referencedMessage` type is now `ReferencedMessage`, not an address-only `MessageReference`. Hand-authored message fixtures must supply the resolved message shape or omit the optional field. Address-only operations can continue to use `MessageReference`. Additional retained context counts toward configured cache and collector byte budgets

    Add explicit attachment URL refresh and endpoint-specific audit reasons through both APIs. Refresh preserves exact signed strings and does not download attachments. OAuth preflight now rejects overlong or noncanonical opaque values rather than changing them and bounds supplied scope arrays to 256 entries before deduplication. Member-role replacement enforces provider signed-identifier bounds

    Improve resource-aware refill pacing, unrelated user and DM cache reads, incremental cache byte accounting and concurrent member-search preflight without replaying ambiguous writes. Scope logical scheduling to the owning Effect clock while retaining separate host-safety watchdogs

    Native owner-backed gateway, REST, collector, member-stream, cache and presence timing now follows the Clock supplied when the client is created. Applications overriding logical time must create the client under that Clock rather than replacing it only around a later operation. Ownerless utilities retain their documented executing-clock behavior

- 7733b23: The `EmbedBuilder.field` method takes its display setting as a named option, following the rule that settings are option objects rather than boolean positionals. The new `EmbedFieldOptions` type describes it

    Migration: Replace `field(name, value, true)` with `field(name, value, { inline: true })`, and drop a `false` third argument. A leftover boolean or other non-object third argument throws `ConfigurationError` with a hint naming `{ inline: true }`

- c8c87b0: `Embed.provider` and `EmbedChild.provider` now have their own `EmbedProvider` type, with only `name` and `url`, matching what Fluxer sends. They were typed as `EmbedAuthor`, whose `iconUrl` and `proxyIconUrl` never arrived on a provider. `EmbedProvider` is exported from both entry points, and a provider's icon fields are no longer decoded
- 7733b23: Base every SDK error on the exported `FluxerlyError` with a stable `code`, an optional fix `hint`, frozen `details`, a standard `cause` and `toJSON()`.
  Errors now keep the application or transport failure that caused them. A network failure is kept as a cause that records only the transport error code, such as `ECONNRESET`, never the transport message. API validation failures include the sanitized field path with each error code.
  Messages and `toJSON()` output mask credential patterns, including application text quoted by `ApplicationError` and `SdkDefect`, while `cause` keeps the original value.
  Masking applies to error text, `describeError` output and log records. It covers bare Fluxer bot tokens of the form `<application_id>.<secret>`, keeping the application ID. It also covers the value after an assignment to a key ending in `token` or `secret`, such as `FLUXER_BOT_TOKEN=`, the value after a quoted key such as `"botToken":`, and a credential-shaped value after an unquoted key and a colon, so prose such as `Missing token: check the configuration` stays readable

    Add `describeError(error)` for readable output with the code, hint, safe details and cause chain. It collapses stack frames inside the SDK and Effect into one line and prints no frames for expected SDK errors other than `ConfigurationError` and `SdkDefect`. It also accepts an Effect Cause and describes each failure, defect and interruption, so native programs can pass `exit.cause` directly. A thrown value that is not an Error is named `Non-Error value (string)` and similar.
    Add `errors` with `apiCode`, `isRetryable` and `match`. The `errors.apiCode(error)` helper returns the recognized Fluxer rejection category of an operation error, such as `"missingPermissions"` or `"twoFactorRequired"`, and undefined for every other value, so `errors.apiCode(result.error) === "missingPermissions"` works on any error of an operation's Result without checking its `_tag` first.
    A read that failed after it was sent records `details.read`, so `errors.isRetryable` treats it as safe to repeat, unlike a write with an unknown outcome.
    Add `ApplicationError` for failures raised by application callbacks such as a `runBot` `setup` or `commands` callback or a `keepTyping` task

    Migration: `MessageOperationError`, `ChannelOperationError`, `GuildOperationError`, `UserOperationError`, `WebhookOperationError`, `BotApplicationOperationError`, `AttachmentRefreshError`, `MessageCleanupError`, `MessageError` and `OAuthOperationError` now take one options object, described by `OperationErrorOptions` for the resource operation errors.
    Replace `new AttachmentDownloadError(reason, status, inputValidation)` with `new AttachmentDownloadError({ reason, status, inputValidation, cause })`. `CountOperationError`, `MemberChunkError`, `PaginationError` and `PresenceError` change the same way, taking `{ operation, reason, inputValidation, cause }`, `{ reason, retryAfterMs, inputValidation, cause }`, `{ operation, reason, inputValidation, cause }` and `{ reason, inputValidation, cause }`. `PresenceError` no longer defaults its reason to `input`, and omitted status, retry and input detail values still default to null.
    `ConfigurationError`, `ConnectionError`, `HelperError`, `AssetUrlError`, `CollectorError`, `EventWaitError`, `SupervisorError` and `SupervisorChildError` accept a trailing options object with `cause`. `ConfigurationError` also accepts `hint` there, and `ConnectionError` accepts `hint` and `details`

- 7733b23: Report every failure that has no returned result, including throwing event handlers, failed commands, collector callbacks and filters, cleanup progress callbacks, message cache callbacks, state observers and overflowing subscriptions.
  Each failure goes to the subscription's `onError`, then the client's new `onError` option, or is logged at Error with its full message, stack and cause chain.
  A `FailureReport` carries the original thrown value unchanged, its kind, and the event, command, subscription and message IDs involved, and `describe()` returns readable text. Native reports also keep the Effect cause

    A failure only queues its report. Each client, subscription and command router hook receives reports one at a time in order through its own bounded queue, so a slow hook never holds up handlers.
    Later reports are logged and counted instead, and a failing hook is logged together with the original failure without being retried.
    Shutdown interrupts running hooks without waiting for one that never finishes, and logs the interrupted and queued reports.
    Command routers now report failures with the command name, including failed `onUnmatched` callbacks and parsers, and rejected or unmatched commands are logged at Debug and counted

    Migration: `HandlerErrorReport` is replaced by `FailureReport`, and the message cache `onError` option and `CachePolicyErrorReport` are removed in favour of the client's `onError`.
    A message cleanup `onProgress` callback that throws, rejects or returns an Err is now reported to `onError` with kind `progress` instead of being ignored, and cleanup continues. The callback stays synchronous, so a returned Effect is not run and is reported as a `TypeError`.
    `SdkDefect` now keeps each fault's original value in `reasons` and its first fault as `cause`. A fault from an application callback, or a throw while the SDK reads caller-supplied options or input, such as a property getter or a caller AbortSignal's `aborted` getter or listener methods, has origin `application` and code `application.defect`. Other faults, including faults in SDK work around those reads, have code `sdk.defect`

- 7733b23: Invalid data from the Fluxer gateway, such as a frame that is not JSON, a second HELLO or READY, or a sequence that goes backwards, no longer ends the client at once. The shard logs the failure with `fields.reason` set to `protocol` and reconnects with a new session. Three such failures in a row without a healthy connection between them end the shard with a protocol `ConnectionError` as before. Oversized frames, invalid UTF-8, binary frames and `gateway: { onMalformedDispatch: "terminate" }` still end the shard without retrying

    Migration: A single invalid gateway message no longer ends `client.run`, because the shard reconnects. The protocol `ConnectionError` now arrives only after three such failures in a row

- 7733b23: The `runBot` function lets running work finish before it stops, in both entry points.
  When its `signal` aborts, or SIGINT or SIGTERM arrives with `processSignals: true`, the bot stops accepting new events and gives running handlers and commands, events already waiting for them and their REST requests up to 5,000 ms to finish. Then it shuts down as before and cancels whatever is left. The new `drainMs` option changes that time. A stop caused by a failure still shuts down at once. Sending the same process signal again ends the process at once with the default Node.js behavior

    Add `ShutdownOptions` with `drainMs` to `client.shutdown(options)` in both entry points for the same drain outside `runBot`. Without options, `shutdown()` still cancels running handlers at once.
    During a drain the connection state stays as it was, new subscriptions and event waits start closed, and handlers can still send requests. The drain ends as soon as no work is left, logging `lifecycle.drained`. When the time runs out, a `lifecycle.drainTimedOut` Warn record names how many handlers, events and requests were cut off. A `lifecycle.draining` Info record marks the start.
    An invalid `drainMs` throws `ConfigurationError` in the default API and dies with it in the Effect API

    Supervised children drain the same way when the supervisor stops them, for up to the supervisor's `shutdownTimeoutMs` minus one second, which keeps that second for closing the connection. A child whose client stopped on its own is not drained

    Migration: To keep cancelling running handlers as soon as the bot is asked to stop, pass `drainMs: 0` to `runBot`

- 7733b23: Cache entries for communities, which Fluxer calls guilds, and for members, roles, emojis, stickers and channels now survive a successful Resume, because Fluxer replays every missed event on Resume or refuses the session. They are cleared when a shard has to start a new session. Users, direct messages and messages are still cleared on every lost connection

    A `guildCreate` event now fills the enabled role, emoji, sticker and channel caches from its snapshot and replaces that community's earlier entries, so a new session rebuilds them without REST requests. Members are not replaced, because the snapshot lists only a few. With the member cache enabled, the ones it lists are stored beside the others

    Migration: Code that relied on community caches being empty after a reconnect should call `guilds.fetch` and the other fetch methods when it needs current state, since a cached entry now stays across a Resume

- 7733b23: Skip a known gateway event that fails validation instead of ending the client. The SDK logs `gateway.dispatchRejected` with the event type and failing field path, clears cache entries the event could have changed and counts it.
  Set `gateway: { onMalformedDispatch: "terminate" }` to end the shard with a protocol `ConnectionError` instead

    Add an `overflow` handler option with `stop`, `dropOldest` and `dropNewest` policies. Every dropped event is logged at Warn and counted in `diagnostics().counters.eventsDropped`.
    Handlers registered with `client.on` drop the oldest waiting event by default when their queue is full, as `runBot` handlers and command routers do, and the handler keeps running.
    An unknown event name fails with `ConfigurationError` whose hint suggests the closest valid name when one is similar

    Migration: A full `client.on` queue no longer ends the subscription. To keep that behavior, where `waitForClose` returns `EventOverflowError`, pass `{ overflow: "stop" }` to `client.on`. The `subscribe` streams, event waits and collectors still end on overflow.
    Event handlers passed to `runBot` now run `messageCreate` up to eight at a time and drop the oldest waiting event when their queue is full instead of stopping the bot.
    Pass `{ handler, concurrency, overflow, maxPendingMessages, maxPendingBytes, onError }` instead of a function to change this per event. Command routers attached without options, or with undefined settings, also run up to eight commands at a time and drop the oldest waiting message

- abb5d3f: Received `message.messageReference` now has its own type, `MessageContextReference`, separate from the `MessageReference` that message operations take in both APIs. Its `channelId` is required and `id` is optional. Channel-follow notices, which have no message ID, now decode in events and REST reads, including minimal message field selections. A present but malformed ID still fails

    This is a breaking type change: Check that the received context has an ID and build a `MessageReference` from both fields before passing it to fetch, reply or another message operation

    Add `MessageType.ChannelFollowAdd` and the received-only flags `MessageFlags.Crossposted`, `MessageFlags.IsCrosspost` and `MessageFlags.SourceMessageDeleted`. Fluxer sets these publishing flags itself. Sending and editing continue to accept only `SuppressEmbeds` and `SuppressNotifications`, with other flags rejected before sending the request

- 2d263aa: Fluxerly needs Node.js 24.15 or newer, up from 24.11, because that is the oldest Node 24 release npm 12 supports
- 7733b23: Each helper has one public name, and the role hierarchy helpers join the other pure helpers in a namespace:

    - The top-level `createPkce` export is removed. Use `oauth.createPkce`, which is unchanged
    - The `hierarchy` namespace replaces `canManageHierarchy`, `compareHierarchy` and `isAboveInHierarchy` with `hierarchy.canManage`, `hierarchy.compare` and `hierarchy.isAbove`. The `HierarchyHelpers` type describes it

    Migration: Replace `createPkce()` with `oauth.createPkce()`, and each loose hierarchy function with its `hierarchy` method

- 7733b23: Reject misspelled and unsupported top-level option keys in `createClient`, `runBot` and `supervisor.create` in both entry points with `ConfigurationError`, whose hint names the closest supported key, such as `events` for `event`.
  The `clientOptions` of `supervisor.child.run` are checked the same way, where an unknown key was silently dropped before, so the child client ran without it.
  Unsupported keys in the nested `logging`, `cache`, `cache.messages`, `cache.<kind>`, `connection`, `connection.recovery`, `uploads`, `gateway`, `sharding`, `instance` and supervisor `restart` settings are named in the message with the same suggestion, and a removed logging setting names its replacement

    Normalize the configured token: Surrounding whitespace and one pair of matching quotes, which `.env` files often add, are removed.
    A token that starts with a `Bot` or `Bearer` scheme is rejected with `ConfigurationError`, since the SDK adds the `Bot` scheme itself.
    The `auth.rejected` hint suggests checking the configured value before regenerating the token

    Migration: Remove option keys that `createClient`, `runBot`, `supervisor.create` or the `clientOptions` of `supervisor.child.run` do not support, including unknown nested keys such as a `connection` key other than `startupTimeoutMs`, `maxStartupAttempts` and `recovery`, and pass the bare token without a `Bot ` or `Bearer ` prefix

- abb5d3f: Remove the retired phone-verification level. The `GuildVerificationLevels.VeryHigh` constant is gone and guild edits reject level 4 before the request. Level 4 received from older instances decodes as `High` (3), matching Fluxer. Other out-of-range levels still fail decoding. The `ApiProviderCode` type drops `GUILD_PHONE_VERIFICATION_REQUIRED`, and an unrecognized code stays in `details.providerCode`
- 7733b23: Return plain values from the local helpers in both entry points, and throw their existing error for invalid input, which indicates a programming mistake.
  This covers `format`, `snowflakes`, `permissionBits`, `colors`, `text.split`, `links`, `assets`, the role hierarchy helpers in `hierarchy` and the `assets` and `links` helpers returned by `client.instance.resolve()`.
  Invalid input throws the same `HelperError`, `AssetUrlError` or `GuildOperationError` with the same `operation` and `reason` that the Result or Effect previously carried.
  In the native API such a throw inside Effect code becomes a defect rather than a typed failure

    Add `format.tryParseMention`, `format.tryParseTimestamp`, `format.tryParseCustomEmoji`, `snowflakes.tryParse` and `colors.tryParse` for text received from users.
    They apply the same rules as their plain counterparts without throwing, returning a Result in the default API and an Effect that fails with `HelperError` in the native API

    Migration:

    - In the default API, helpers such as `format.userMention(id)` now return plain values directly, so drop `isOk()`, `value` and `_unsafeUnwrap()` handling from helper calls, and catch `HelperError` only where invalid input is possible
    - In the native API, helpers are no longer Effects, so drop `yield*` and `Effect.runPromise` around calls such as `format.userMention(id)`, `links.installation(id)`, `assets.displayAvatar(user)`, `hierarchy.canManage(input)` and `resolved.links.channel(target)`
    - Parse untrusted text with `format.tryParseMention(text)`, `format.tryParseTimestamp(text)`, `format.tryParseCustomEmoji(text)`, `snowflakes.tryParse(text)` or `colors.tryParse(input)` instead of `parseMention`, `parseTimestamp`, `parseCustomEmoji`, `snowflakes.parse` or `colors.parse`, which now throw
    - Native code that deferred validation by building a helper Effect before its input changed now reads the input when the helper is called

- 7733b23: Make public types describe what Fluxer actually sends and what builders accept.
  `GuildChannel` is a union of `GuildTextChannel`, `GuildAnnouncementChannel`, `GuildVoiceChannel`, `GuildCategoryChannel`, `GuildAnnouncementThreadChannel`, `GuildPublicThreadChannel`, `GuildPrivateThreadChannel`, `GuildForumChannel`, `GuildMediaChannel`, `GuildLinkChannel` and `GuildUnknownChannel`. Comparing `channel.type` with a `ChannelType` constant narrows it to exactly that shape, so `if (channel.type === ChannelType.Voice)` yields a `GuildVoiceChannel`. A channel type this SDK version does not know arrives as a `GuildUnknownChannel` whose `type` is `"unknown"` and whose `rawType` holds the number Fluxer sent, so a `switch` on `type` that also handles `"unknown"` is exhaustive.
  `PresenceUpdate.status` is an `ObservedPresenceStatus`, and an unrecognized status from Fluxer becomes `"unknown"` instead of an arbitrary string.
  `EmbedBuilder.color` accepts any `ColorInput`, such as `"#ff8800"` or an RGB tuple, and `EmbedBuilder.timestamp` accepts a `Date`, epoch milliseconds or an ISO string. An invalid color, or an invalid `Date` or number, throws `HelperError` with operation `embed.color` or `embed.timestamp`.
  The type error from calling `build()` on an empty `MessageBuilder` now names the missing body, through the exported `MissingMessageBody` type.
  Default clients, OAuth clients, webhook clients, subscriptions and collectors support `await using`, which shuts a client down or closes a subscription or collector and waits for its cleanup

    Migration:

    - Narrow a `GuildChannel` on `type`, for example with `ChannelType.Voice`, before reading `bitrate`, `userLimit` or other fields that belong to one channel type
    - Handle channel types outside `ChannelType` by checking `channel.type === "unknown"` and reading the Fluxer number from `channel.rawType`. A numeric `type` no longer carries an unknown type
    - Compare `PresenceUpdate.status` against the listed values and handle `"unknown"` instead of Fluxer strings outside that list
    - `EmbedBuilder.color(value)` converts its input, so pass the color directly rather than converting it first. A number outside the 24-bit range now throws
    - `EmbedBuilder.timestamp(value)` converts a `Date` or number with `toISOString()`. An invalid `Date` or number now throws instead of producing an invalid embed

- 7733b23: Public types now use one name per concept, and API rejection details are readable in the reference, in both entry points

    - `MemberSearchHit.globalName` and `OAuthIdentity.globalName` are now `displayName`, the name `User` and `MessageUser` already use for the account-wide display name. The `display.name` helper therefore reads it from member-search hits and OAuth identities too
    - The deprecated `MessageMention` alias is removed. `MessageUser` is the only name for the partial-user shape in mentions and references
    - `ApiErrorDetail` and `ApiValidationErrorDetail` are plain interfaces. The new `ApiErrorCode`, `ApiProviderCode` and `ApiValidationCode` unions list every recognized category and server code to branch on. The `explanation` fields are typed `string`, and `validationErrors` is present only when `code` is `invalidFormBody`
    - The `@neontechspace/fluxerly/effect` entry point no longer exports the ten default-API option types `DefaultMemberChunkOptions`, `DefaultCountOperationOptions`, `DefaultBotApplicationOperationOptions`, `DefaultExpressionDeleteOptions`, `DefaultUserOperationOptions`, `DefaultWebhookOperationOptions`, `DefaultAttachmentDownloadOptions`, `DefaultAttachmentRefreshOptions`, `DefaultAttachmentStreamOptions` and `DefaultMessageCleanupOptions`. No Effect member accepts them

    Migration:

    - Read `displayName` instead of `globalName` on `MemberSearchHit` and `OAuthIdentity`
    - Replace `MessageMention` with `MessageUser`
    - Use `ApiErrorCode`, `ApiProviderCode` or `ApiValidationCode` to branch on codes. Code that compared `explanation` against literal types compares strings instead
    - Effect code that imported one of these types imports the default-API type from `@neontechspace/fluxerly` under its name without the `Default` prefix, or `RequestOptions` or `AuditedRequestOptions` for the operation option types, or uses the Effect option type of the same operation

- 7733b23: Return a Result or a failing Effect only where a failure can happen at runtime, such as a request, a gateway command, an event wait or a collector's outcome.
  Local setup returns its value directly: Creating clients, registering handlers, creating command routers and reading caches.
  Misuse of that setup, such as invalid options, a missing token or an unknown event name, throws `ConfigurationError` in the default API and is a defect in the native API, so a misconfigured bot fails at startup instead of returning an easily ignored Err.
  An Err returned or resolved by an application callback, including event and command handlers, guards, middleware, collector callbacks, `onError` hooks, state observers and supervisor configuration, is now reported like a throw of its error

    The default API exports `orThrow`, which returns a Result's value or throws its error and also accepts a Promise of a Result, and re-exports the `Result` and `ResultAsync` types.
    Callback return types accept `unknown`, and handler, collector and supervisor signals are typed as `AbortSignal`.
    A missing or blank `token` is accepted by the types as `string | undefined` and throws `ConfigurationError` with a hint that the environment variable holding it is probably unset

    Migration:

    - Default `createClient(options)`, `createWebhookClient(options)`, `oauth.create(config)` and `supervisor.create(options)` return the client or supervisor directly. Drop `isErr()`, `value` and `_unsafeUnwrap()` handling and catch `ConfigurationError` only where options come from untrusted input
    - Native `createClient`, `createWebhookClient`, `oauth.create` and `supervisor.create` no longer fail with `ConfigurationError`. Invalid options become a defect, so handlers for that typed failure can be removed
    - Default `client.on(event, handler)` returns the `Subscription`, `client.subscribe(event)` returns the `EventSubscription`, and `messages.collect(...)` and `messages.collectReactions(...)` return the collector directly. A gateway that is not ready or an aborted signal now appears in the collector's `result()` instead of the creation result. Native `on`, `collect` and `collectReactions` no longer fail, and a native `subscribe` stream fails only with `EventOverflowError`
    - Cache lookups such as `client.messages.get(reference)` return the cached value or `undefined` directly, and return `undefined` after shutdown instead of `ClientClosedError`. A malformed ID throws the namespace's operation error with reason `input` in the default API and is a defect in the native API. Native lookups otherwise return an Effect that never fails
    - The default `client.cache.entries(kind)` returns the array directly, and native `cache.entries` never fails
    - The `client.permissions.calculate(input)` method returns the `bigint` directly in both entry points and throws `GuildOperationError` with reason `input` for inconsistent data
    - Command routers return values directly in both entry points. The `commands.create`, `register`, `registerMany`, `registerGroup`, `help` and `commands.memoryCooldowns()` calls throw `ConfigurationError` for invalid definitions, and the default `attach` returns the `Subscription`. Drop `yield*` in front of those calls in native code, where `attach` remains an Effect
    - A default cooldown store's `claim` returns the claim or a Promise of it rather than a Result
    - Callbacks that returned an Err to signal an ignored outcome now report a failure. Return nothing, or handle the Result inside the callback, when the failure is expected
    - The `RegistrationError` and `CollectorRegistrationError` exports are removed, because registration misuse now throws `ConfigurationError` and a registration during shutdown returns a closed handle
    - TypeScript consumers that read handler signals or use `await using` need `AbortSignal` and `AsyncDisposable` from the Node.js types, for example `"types": ["node"]`

- 7733b23: Command `id` arguments now accept only IDs in the 64-bit ID range, in both entry points. A valid ID is a nonzero decimal without leading zeroes, up to `9223372036854775807`.
  The same limit applies to IDs inside the accepted mention forms.
  The value `0` and longer or larger values are now rejected as `Invalid` before the command runs.
  Commands that relied on `0` or out-of-range tokens reaching the handler need a `custom` argument instead
- 7733b23: Command cooldowns no longer turn users away because a memory store is full, and commands can be hidden from help and suggestions, in both entry points

    - A memory cooldown store never refuses a new key. When it is full, it removes expired keys first, then the reservation that expires soonest, which lets that key run again early. This applies to `commands.memoryCooldowns()` and to each router's own store
    - The default limit rises from 1,024 to 10,000 keys, and the router option `cooldowns: { maxEntries }` sizes a router's own store, for example `commands.create({ prefix: "!", cooldowns: { maxEntries: 50_000 } })`
    - Commands and groups accept `hidden: true`. Generated help leaves them out, along with everything inside a hidden group, and selecting a hidden group in `help` throws `ConfigurationError` as for a missing one. Hidden commands still run when invoked, so guard the ones that need it

    Migration:

    - The `CooldownCapacity` claim and the `CommandCooldownCapacity` rejection are removed, because a built-in store no longer refuses a key. A custom store returns only `CooldownAcquired` or `CooldownActive`, and any other claim fails the command with `ConfigurationError`. Code that handled either removed tag can drop that branch
    - Code that relied on the old limit of 1,024 keys, for example to cap memory, passes `maxEntries` to `commands.memoryCooldowns` or the router's `cooldowns` option
    - Owner-only and other private commands that must not appear in help set `hidden: true` instead of filtering them in every `help` call's `include`

- 7733b23: Registering a subscription or collector after client shutdown has begun no longer fails with `ClientClosedError` at registration, in both entry points. A handler that is still running when shutdown starts can register, which is a runtime race rather than misuse

    - A `client.on` or `client.subscribe` registration, including a command router's `attach`, returns an already-closed subscription. Its handler never runs, `waitForClose` succeeds and the default `next` returns `Ok(null)`. The native `subscribe` Stream ends without events. Each such registration writes a Warn log record with code `events.registeredAfterShutdown`
    - A `messages.collect` or `messages.collectReactions` registration returns a collector whose `result` fails with `ClientClosedError`, as it does for a collector already running when shutdown starts
    - Invalid arguments are misuse and throw or die with `ConfigurationError`, whatever the client state. Registering middleware with `client.use` on a closing client throws or dies with `ClientClosedError`

    Migration:

    - Code that handled `ClientClosedError` from these registrations reads the handle instead. Check `client.state`, or read the collector's `result` for `ClientClosedError`

- 7733b23: Configure a whole bot with one `runBot` options object in both entry points.
  A `commands` option routes prefix commands, `setup` runs after every handler is registered and before the connection starts, and `onError` and `processSignals` sit beside them.
  The `runBot` function checks every option, including event names, event delivery settings and client settings, before any client, process signal listener or request exists, even when the `signal` is already aborted. Invalid configuration other than a missing or blank `token` throws `ConfigurationError` at the call, or is a defect in the native API.
  It then creates the client and registers every event and command synchronously. An aborted `signal` with valid options returns success without creating a client.
  A failed `setup` or an application error thrown by a `commands` register callback is an application failure, reported as `ApplicationError` with the original value as `cause`. In the default API, a `setup` callback that throws, rejects or returns an Err gives `source` `"runBot setup"`, and in the native API a failed `setup` Effect gives the same. A register callback that throws gives `source` `"runBot commands"` in both APIs. A failed `setup` stops the bot before connecting and shuts down its client, and a failed register callback stops it before any client exists. Misuse inside the register callback is `ConfigurationError`, and an `SdkDefect` or a native defect keeps its original cause

    Commands gain features for common bot needs:

    - The `guard` option accepts one guard or an array, and a guard can return `{ deny: "reason" }`. The exported `guards` provide `guildOnly()`, `dmOnly()`, `ownerOnly(ids)` and `requirePermissions(names)`
    - The `guildOnly()` guard allows a message sent in a community, which Fluxer calls a guild, and denies every other message without a request. The `dmOnly()` guard allows only a confirmed one-to-one or group conversation: It checks the direct-message cache, then the channel cache, and otherwise reads the channel once with `directMessages.fetch`, which also fills an enabled direct-message cache. A community channel is denied, and any other failed read fails the command and is reported with the command name. In the Effect API, its error type is `UserOperationFailure`
    - The `requirePermissions(names)` guard reads cached community, member, role and channel data first. It reads a cached channel that lacks its overwrite list again, and denies the command when a fetched channel that is not a thread still lacks that list
    - The `cooldown` option accepts `{ durationMs, per }` with `per` set to `"user"`, `"channel"` or `"guild"`, and uses a memory store owned by the router when `store` is omitted
    - The router's `use` option adds middleware that wraps every command and can stop it by not calling `next`. In both APIs, `next` fails with the command's own error, and each middleware stage and the command run at most once per message, even when `next` is called again or evaluated concurrently. A command failure is reported once with its command name, whatever the middleware does with it. Middleware that fails with a different error adds its own report after the command's failure
    - Setting `onReject: "reply"` sends a short explanation, such as `Missing name. Usage: !greet <name>`, the guard's reason or the cooldown's remaining time. The commands of `runBot` use it by default, while a router from `commands.create` gives no feedback unless `onReject` is set. Setting `onReject: "silent"`, on a router or on one command, sends nothing, and the rejection is still counted and logged at Debug as `commands.rejected`. An active cooldown key is answered once until its retry time, and a guard denial once per user and command every 5 seconds, while argument rejections are answered each time. A skipped reply still counts as a rejection and is logged at Debug with `feedbackSuppressed`. An `onReject` function receives every rejection. Native replies measure the remaining time with the handler's Effect Clock
    - Setting `mentionPrefix: true` accepts a mention of the bot, `<@id>` or `<@!id>`, as a prefix, and the `prefix` option can be resolved asynchronously. The bot's ID comes from the user in the gateway's READY. When READY lacks it, one shared `users.fetchSelf` read supplies it, and a failed read is logged at Warn and retried after a backoff that starts at 5 seconds and doubles up to 5 minutes
    - An unknown command name passed to `onUnmatched` and its Debug `commands.unmatched` log record carry `suggestion`, the closest registered command or group name when one is similar. Two swapped adjacent characters count as one edit, so `pnig` suggests `ping`. Hidden commands and everything inside a hidden group are never suggested
    - The bound `reply` accepts a plain string
    - Argument descriptors add `min`, `max` and `default` for integers and numbers, and new `duration`, `member` and `custom` types. A `member` argument accepts only IDs in the 64-bit ID range, as `id` does. A `custom` parse function is synchronous: A returned Err fails the command like a throw, and a returned Promise or Effect is not run as the value but fails the command with `ConfigurationError` for field `command`, without an unhandled rejection

    Migration:

    - The `runBot(options, install, runOptions)` form is removed. Move event handlers into `events`, commands into `commands`, other startup work into `setup(client)`, and `runOptions` settings such as `signal` and `processSignals` into the options object
    - Code that checked `runBot`'s Result for configuration failures catches the thrown `ConfigurationError` instead, except for a missing or blank `token`, which stays in the Result. The Result reports connection failures, cancellation and stopped workers as before, and a failed `setup` or `commands` callback as `ApplicationError`. A handler or command router set to `overflow: "stop"` that overflows is reported and stops the bot, and the run fails with `CriticalWorkerStoppedError`, whose `cause` is the subscription's `EventOverflowError`. So `EventOverflowError` is no longer part of the `runBot` error type in either API. Match `CriticalWorkerStoppedError` instead in code that matches on `runBot` failures, or set `overflow` to `dropOldest` or `dropNewest` to keep the bot running
    - `CriticalWorkerStoppedError.workerIndex` counts event subscriptions in configuration order, followed by the command router
    - A cooldown without `store` no longer requires one. Pass `per` instead of building the key from the message when the default key fits
    - Keyed `registerMany` entries may omit `arguments` for unrestricted raw args. TypeScript projects with `exactOptionalPropertyTypes` omit it rather than pass `arguments: undefined`
    - The commands of `runBot` now answer a rejected command. Set `onReject: "silent"` in the `commands` option of `runBot` to keep rejected commands unanswered. Unmatched commands, and rejected commands of a router from `commands.create`, still get no reply unless `onUnmatched` or `onReject` asks for one

- dd52acd: The `runBot` function now skips `messageCreate` and `messageUpdate` events written by bots, including the bot's own messages, before they reach its `events` handlers or its `commands` router, in both entry points. A reply can no longer trigger the handler that sent it, and handlers no longer need a `message.author.isBot` check.
  The new `ignoreBots` option controls this in one place and defaults to `true`. Setting it to `false` lets both the handlers and the prefix commands see bot-authored messages. A `commands.ignoreBots` setting, when present, still decides for the prefix commands alone. A value other than a boolean is misuse. The `createTestBot` functions of both testing entry points accept the same option

    Migration: A bridge, logging or moderation bot that handles messages from other bots passes `ignoreBots: false` to `runBot`. Bots built with `createClient` and `client.on` are not affected

- 944c7bf: A missing or empty token no longer makes `runBot` throw in the default API or die in the Effect API. Once the other options are valid, `runBot` reports it like any failed run before creating a client: It logs the `ConfigurationError` once without a stack trace, sets `process.exitCode` to 1 unless `reportFailure` is `false`, and returns it as an Err in the default API or fails with it in the Effect API. Both `runBot` failure types now include `ConfigurationError`. Other invalid options still throw in the default API and die in the Effect API, and `createClient` still rejects a missing token as misuse

    The missing-token hint now also covers projects created by `fluxerly init`: Set `FLUXER_BOT_TOKEN` in the `.env` file that init wrote

    Migration: Code that caught the thrown `ConfigurationError` for a missing token around a default `runBot` call reads it from the returned Err instead. Effect code that handled the defect handles the typed `ConfigurationError` failure

- 37612fd: A `runBot` handler set to `overflow: "stop"` whose queue fills now stops the bot in both entry points. The bot previously kept running without that handler, as its API comments said, so the handler's events stopped arriving while the bot looked healthy. The run now fails with `CriticalWorkerStoppedError`, whose `details` hold the `event`, the exceeded `limit`, `messages` or `bytes`, and its `capacity`, and whose `cause` is the subscription's `EventOverflowError`. The overflow itself is still reported to `onError` or logged. A bot that should keep running sets `overflow` to `dropOldest` or `dropNewest`, which are unchanged
- dd52acd: The default API's `runBot` now handles SIGINT and SIGTERM unless `processSignals` is `false`. Ctrl+C or a stop from a process manager such as Docker, systemd or PM2 requests a normal stop that drains running work for `drainMs`, then the listeners are removed and the process can exit. The runner still never exits the process itself, and `processSignals: true` is no longer needed

    The Effect API's `runBot` keeps process signals opt-in. A launcher such as `NodeRuntime.runMain` already interrupts the program on these signals, and a second handler would race its interruption. Set `processSignals: true` there only when nothing else handles the signals

    Migration: An application that handles SIGINT or SIGTERM itself, or runs several bots in one process with its own shutdown, passes `processSignals: false` to the default `runBot`

- 7733b23: The `runBot` function reports a failed run for the process by default, in both entry points.
  When the bot stops because of a failure, it logs that failure once as an Error record with code `lifecycle.botFailed` and sets `process.exitCode` to 1. It skips the record when the client already logged the same error, such as the `lifecycle.connectionEnded` record of a rejected token, so the failure appears once. The failure is still returned, and a normal stop or an interruption reports nothing. The native API also reports a defect this way, including misuse found before any client exists, such as a missing token or a misspelled option key. In the default API, misuse throws `ConfigurationError` and a defect rejects with `SdkDefect`, which Node.js prints before it exits with a failing code.
  A bot entry point therefore needs no try/catch: `await runBot({ ... })` is complete in the default API, and so is `await Effect.runPromiseExit(runBot({ ... }))` in the native API

    Migration: Code that already logs the returned failure and sets the exit code can drop that handling. To keep full control of the failure output and exit status, pass `reportFailure: false`

- abb5d3f: Message search no longer fails when a result comes from an unnamed group DM, in both entry points. Fluxer now sends `name: null` for such channels, so `MessageSearchChannel.name` is now `string | null` when present, and code that reads it must handle null
- 7733b23: Forward each supervised child's output in the supervisor's console format by default, and add the `childOutput` supervisor option with `prefix`, `inherit` and `ignore`.
  Readable output labels each line with its shard or child ID. JSON output stays valid JSON Lines: A child's SDK record gains `fields.child`, another JSON object passes through unchanged and other text becomes a `supervisor.childOutput` record.
  With `prefix`, children receive the supervisor's format and color through `FLUXERLY_LOG_FORMAT` and `FLUXERLY_LOG_COLOR` unless those variables are already set. Very long lines are truncated with a marker, forwarding respects output backpressure, and exit handling waits briefly for a child's final output, such as a crash stack trace.
  The supervisor now logs child start, exit, crash, restart and spawn failures, and spawn errors keep their original cause. The new `logging` supervisor option accepts the client logging settings for these records

    Migration: Supervised child output was previously discarded. Set `childOutput: "ignore"` to keep discarding it

- 7733b23: Supervisors now restart a crashed child by default, with the documented defaults of `SupervisorRestartOptions`: Up to 3 restarts in a row, delays from 1,000 ms doubling up to 30,000 ms, and a fresh budget after 60,000 ms of healthy running. Previously an omitted `restart` option meant that one crashed child stopped the whole supervisor and took every shard offline. The `restart` option now also accepts `false`, and the `supervisor.crash` record names that setting when it stops the supervisor

    Restart budgets now count consecutive crashes instead of every crash over a child's lifetime. A child that runs for the new `restart.healthyResetMs` (default 60,000 ms) after finishing configuration gets its full budget and the first delay back at its next exit. When that restores used restarts, the `supervisor.restart` record has `fields.budgetReset` set to true. A crash loop still exhausts `maxAttempts` and stops the supervisor

    Migration:

    - To keep the previous behavior, where one unexpected child exit stops the supervisor, set `restart: false`
    - To keep a lifetime-wide budget in practice, set `restart.healthyResetMs` to a period longer than the expected process lifetime, up to 2,147,483,647 ms. The `restarts` count in `status()` child snapshots also starts again after such a reset

- 314ac29: Test clients in both testing entry points now answer message sends (`POST /channels/:id/messages`) and edits (`PATCH /channels/:id/messages/:id`) that no `rest.respond` registration matches. The reply is a message by the bot account that echoes the request's content, embeds, flags and tts, so a first test needs no response fixture. A registered response still wins, and other unmatched requests still receive a 404 with a `testing.unmatchedRequest` Warn

    Migration: A test that relied on the 404 for an unmatched message send or edit registers that failure with `rest.respond`

- 314ac29: Test waits in both testing entry points, such as `TestRoute.next` and `idle`, no longer fail after a default 2,000 ms. Without `timeoutMs` they wait until their condition holds, the test client shuts down or, in the Effect API, the wait is interrupted, so the test runner's own timeout ends a test that hangs. An explicit `timeoutMs` still fails the wait with `TestTimeoutError`

    Migration: A test that expects `TestTimeoutError` from a wait without options passes `timeoutMs`

- dd54820: Threads, forum channels and media channels now have their own channel shapes in both entry points, instead of arriving as `GuildUnknownChannel`. `ChannelType` gains `AnnouncementThread` (10), `PublicThread` (11), `PrivateThread` (12), `Forum` (15) and `Media` (16), and `GuildChannel` gains `GuildAnnouncementThreadChannel`, `GuildPublicThreadChannel`, `GuildPrivateThreadChannel`, `GuildForumChannel` and `GuildMediaChannel`. A thread flattens Fluxer's thread metadata, such as `archived`, `locked` and `autoArchiveMinutes`, and carries the bot's own `membership` when Fluxer reports it. The `isThreadChannel` function selects every thread type. A forum or media channel carries its tags and post settings, each optional because Fluxer leaves them out of some payloads, such as `guildChannelDelete`. Text and announcement channels gain `defaultAutoArchiveMinutes` and `defaultThreadRateLimitPerUser`. The new constants are `ChannelFlags`, `ThreadAutoArchiveMinutes`, `ForumSortOrder` and `ForumLayout`. The `channels.get` and `channels.fetch` methods can return any of these shapes, and `channels.fetchAll` never lists threads

    `Permissions` gains `ManageThreads`, `CreatePublicThreads`, `CreatePrivateThreads` and `SendMessagesInThreads`, so `permissionBits` and `guards.requirePermissions` accept their names. `MessageType` gains `ThreadCreated` (18) and `ThreadStarterMessage` (21). `MessageFlags` gains the server-managed bits `HasThread` (32) and `FailedToMentionSomeRolesInThread` (256), which message and webhook send and edit operations reject before dispatch. `Message.thread` holds the thread a message started, and `GuildListSummary.threadsActive` reports whether the bot can use threads in a community. The testing fixtures gain `thread()` and `forumChannel()` with the `WireThread` and `WireForumChannel` types, and `guildCreate()` now includes an empty `threads` list

    The new `client.threads` namespace creates, changes, lists and searches threads and manages their members. Its `create` method starts a thread in a text or announcement channel, `createFromMessage` starts one on an existing message, and `createPost` creates a forum or media post with its first message, sending its files in the same multipart request. The `edit` method archives, locks, renames or pins a thread and replaces a post's tags. For reading, `fetchActive` lists a community's active threads, `fetchArchived` reads one page of a channel's archived threads, and `search` reads one page of matching threads, with the first message of each post in a forum or media channel. Every list carries the bot's own `membership` on each thread it joined. A search that Fluxer answers with HTTP 202 while it builds the community's search index returns `{ indexing: true }` without a retry

    Thread membership changes through `join`, `leave`, `addMember` and `removeMember`, and thread members are read with `fetchMember`, `fetchMembers` and `iterateMembers`. With `withMember`, each member also carries the user's community membership, decoded with the thread's community from the channel cache or from one extra channel read. Failures are `ChannelOperationError` values whose operation names the `threads` method, and a missing-permission rejection of `create`, `createFromMessage`, `createPost`, `edit`, `fetchArchived`, `search`, `addMember` or `removeMember` lists the permissions that method needs

    Forum and media channels can be created and managed through `channels`. Creating a channel accepts `ChannelType.Forum` and `ChannelType.Media` with `availableTags`, `defaultReactionEmoji`, `defaultSortOrder`, `defaultTagSetting`, `flags`, a `topic` of up to 4,096 characters and, on forum channels, `defaultForumLayout`. Text and announcement channels accept `defaultAutoArchiveMinutes` and `defaultThreadRateLimitPerUser` on creation, and `channels.edit` accepts those two settings and every forum setting, including a complete `availableTags` list. On creation, a setting that the chosen channel type cannot have fails with reason `input` before any request. An edit cannot tell the channel's type, so `channels.edit` accepts every setting and leaves that check to Fluxer. Both methods fail with reason `input` before any request when a value has the wrong format or range, such as more than 20 tags, while checks that need the channel or community, such as whether a tag emoji exists, stay with Fluxer. The new `channels.createForumTag`, `channels.editForumTag` and `channels.deleteForumTag` change one tag and return the updated forum or media channel. The `editForumTag` method replaces the tag, so an omitted `moderated` value or emoji resets. A permission rejection of any of the three lists `ViewChannel` and `ManageChannels` in `details.requiredPermissions`

    Webhook clients can now reach threads. `WebhookMessageInput` gains `threadId`, sent as the `thread_id` query parameter, and, on new messages, `threadName` to start a forum or media post with up to five `appliedTagIds`. The SDK rejects `threadName` together with `threadId`, `appliedTagIds` without `threadName`, and `threadName` on a reply or forward before any request. The `fetchMessage`, `editMessage` and `deleteMessage` methods take `WebhookMessageOperationOptions` with a `threadId` to reach a message in a thread

    Thread gateway events now have their own typed events. The `threadCreate` event delivers a `ThreadCreateEvent`, the thread plus `isNewlyCreated`, which is false when the bot joined or was added to an existing thread. The `threadUpdate` event delivers the changed thread, `threadDelete` a `ThreadDeletion` with the thread's ID, community, parent and type, `threadListSync` a `ThreadListSync` with the bot's active threads in a community or in some of its channels, and `threadMembersUpdate` a `ThreadMembersUpdate` with the members who joined and the IDs of those who left. The `"channel"` handler partition keys thread events by their thread. Automatic event filtering suppresses unused thread dispatches, keeps every thread dispatch while the channel cache is enabled and keeps `THREAD_DELETE` while the message cache is enabled

    The channel cache now holds threads. A community snapshot fills it with the active threads the bot can view, leaving out a malformed thread with a `gateway.threadSkipped` Warn record instead of failing the snapshot. Thread create and update events store the thread, a thread deletion removes it, and a thread list replaces the cached threads it covers. The `threads.fetchActive` list also enters the cache, while archived pages, search results, forum posts and member reads do not. A change to the bot's own membership of a thread removes that thread, and a completed Resume removes the resumed shard's threads, because Fluxer never replays thread lists. A `channels.fetchAll` result keeps cached threads, and an operation confined to one thread clears only that thread

    Deleting a text, announcement, forum or media channel deletes its threads without thread deletion events. The channel cache removes the threads whose parent is the deleted channel, and the message cache removes the messages of every channel in that community, or without community context, that the channel cache does not hold. Without the channel cache that is every such message, because a message does not record its thread's parent. A thread deletion removes the thread's messages

    Permission checks now handle threads. A thread has no permission overwrites of its own, because Fluxer calculates its permissions in its parent channel and then grants `SendMessages` in the thread exactly when `SendMessagesInThreads` is granted. The new `PermissionInput.parentChannel` supplies that parent to `permissions.calculate`, which applies the same rule. A thread without its parent, a thread with a different channel as `parentChannel`, and a `parentChannel` beside a channel that is not a thread fail with reason `input`. For a thread, `permissions.fetch` also reads the parent channel under the same deadline. The `guards.requirePermissions` guard now reads the thread and then its parent channel, each from an enabled channel cache before a request, and decides by the same rule, where it previously used only the member's role permissions and ignored the parent channel's overwrites. None of these checks covers whether the member can see a private thread or whether the thread is archived or locked. The guard also denies a command, with the reason "This command cannot confirm this channel's permissions", when a fetched channel that is not a thread lacks its permission overwrite list

    Message search no longer fails when a result comes from a thread. Fluxer lists the channel of such a result in a separate thread list, which previously made `messages.search` reject the whole page and stopped `messages.iterateSearch`. `MessageSearchResultsPage.threads` now holds those threads as typed thread shapes, each with the bot's `membership` when the bot has joined it, and `channels` keeps the other channels. Each message's channel appears exactly once across `channels` and `threads`. Audit-log pages and `guildAuditLogEntryCreate` events also no longer fail on a forum or media channel change, because its `available_tags` and `default_reaction_emoji` values now decode as `ForumTag` lists and `ForumDefaultReaction` objects, which `AuditLogChangeValue` gains, and `AuditLogPage.threads` lists the threads that the page's thread actions target

    Rejections of thread, forum tag and webhook post operations carry a reviewed `apiError`. The new `ApiErrorCode` categories are `threadArchived`, `threadLocked`, `threadAlreadyCreated`, `channelHasThreads`, `invalidChannelType`, `forumTagNamesNotUnique`, `forumTagRequired`, `noTagsAvailable`, `mediaChannelRequired`, `webhookForumTargetRequired` and `webhookThreadNameRequiresForum`, each with a hint that names the fix. The active thread, forum tag, pinned post and thread member limits join `resourceLimit`, and a missing forum tag or thread member joins `unknownResource`. `ApiProviderCode` gains the matching Fluxer codes

    Migration: Code that matched `type === "unknown"` for a thread, forum channel or media channel now receives the typed shape, and an exhaustive `switch` over `GuildChannel`, `ChannelType`, `ChannelCreate` or `ApiErrorCode` needs the new cases. A `permissions.calculate` call for a thread passes the parent channel as `parentChannel`. A `gateway.ignoredEvents` list that names a thread dispatch an enabled cache needs, which is any thread dispatch for the channel cache and `THREAD_DELETE` for the message cache, now fails client creation with `ConfigurationError`, so remove the name or turn off that cache. With only the message cache enabled, deleting a text, announcement, forum or media channel now evicts every cached message of its community and every cached message without community context

- 7733b23: Check every validated timestamp, whether received from Fluxer or supplied as a pin cursor, community history cutoff or embed time, with one ISO 8601 grammar: A date, `T`, hours, minutes and seconds, an optional fraction of any length and a `Z` or `±hh:mm` offset, on a real calendar day.
  Accepted values stay exactly as received or supplied. Custom status expiry inputs keep their own rules, which also allow omitting seconds, and attachment expiry times remain unchecked text.
  `GuildEdit.messageHistoryCutoff` now accepts an offset instead of only UTC, discovery times and community history cutoffs from Fluxer accept offsets, and pin cursors and message, pin and community times accept fractions longer than nine digits

    Migration: Member join and timeout times, invite times, ban times and channel last-pin times received in any other form, such as without seconds or a zone, are now rejected. Before, only the date was checked and `Date.parse` had to accept the value

- 7733b23: Every operation that takes an input, query or options object rejects a key it does not support before sending anything, in both API styles. The failure is the operation's own error with reason `input` and an `inputValidation` constraint of `allowedFields`. Its explanation names the key, suggests the closest supported key and lists the supported keys, for example `Unsupported option "timeout" in the operation options. Did you mean "timeoutMs"? Supported options are timeoutMs, signal`

    Operations that sent the request and ignored an unknown key before now reject it: The options of message sends, replies, forwards, edits, deletions, fetches, searches, pins and reactions, the OAuth `authorizationUrl`, `exchangeCode` and `revoke` inputs, and the default API `gateway.send` options. Channel position entries and permission overwrites report an unsupported key separately instead of as a general format failure. The `instance.resolve` and `cache.entries` options name an unsupported key and suggest the closest one in their `ConfigurationError`

    Migration: Remove keys that an operation does not support from its input, query and options objects. Each failure names the first unsupported key it finds

- 7733b23: Log startup, readiness, lost connections with the close-code meaning and the real next step, session resets, long rate-limit waits, event drops, shutdown and every application failure by default.
  Records share one shape with a level, category, stable code, message and safe fields, and never contain the token, authorization values, client secrets, webhook tokens or invite codes

    Configure output through `logging` with `level`, per-category `categories`, `debug`, `format`, `sink`, `dedupe` and `unsafe` settings, or set `FLUXERLY_DEBUG=1` or a list of categories for Debug records.
    The default API prints readable lines in a terminal and JSON lines otherwise, deciding separately for standard output and standard error. Readable lines show the record code after the category, print safe details for every error in the cause chain and collapse stack frames inside the SDK and Effect into one line. The `FLUXERLY_LOG_FORMAT` and `FLUXERLY_LOG_COLOR` environment variables choose the format and color for a client without `format`. The color variable accepts `1`, `true`, `yes` or `on` to force color and `0`, `false`, `no` or `off` to disable it, and an unrecognized value of either variable logs one `sdk.unknownEnvironmentValue` Warn.
    Without `sink` or `format`, the native Effect API logs through the caller's Effect logger with `fluxerly.*` annotations, including `fluxerly.error.code`, `fluxerly.error.hint` and `fluxerly.error.*` details for a failure. Each error in the cause chain adds its own annotations under `fluxerly.error.cause.`, then `fluxerly.error.cause.cause.` and so on. Its records carry masked copies of failures that show their code, so Effect's cause printer never shows credentials or extra error properties.
    Repeated Warn and Error records are collapsed with a repeat count, and `diagnostics().counters` counts failures, drops, retries, rate-limit waits, reconnects and resumes.
    A rate limit whose wait would pass the request deadline fails the request at once, logs `ratelimit.deadline` and is not counted as a wait.
    Failure reports logged instead of reaching an `onError` hook carry `fields.reportOutcome` (`queueFull`, `interrupted`, `clientClosed` or `subscriptionClosed`), and collapsed records carry the suppressed count in `fields.repeated`.
    The `lifecycle.retry` and `lifecycle.connectionLost` records carry `fields.next`, which is `resume` or `identify` and names the next handshake

    Unsafe payload logging prints its Warn banner once before the first payload record at any level, prints nothing for a `silent` category and reads at most the first 64 KiB of each received REST body

    The native API also records `fluxerly.*` tracing spans for gateway connection, REST requests, event handling and command execution, plus REST duration, rate-limit wait, reconnect, drop and handler-failure metrics

    Migration: The `development`, `measurements`, `minimumLevel` and `logger` logging settings, `fromStructuredLogger` and `fromEffectLogger` are removed.
    Use `level` and `categories` for levels, `debug` or `FLUXERLY_DEBUG` for Debug records, and `sink` to forward records to another logger.
    The types `DefaultLogger`, `DefaultLoggingOptions`, `StructuredLogger`, `SdkLifecycleEvent`, `SdkLifecycleLogRecord`, `SdkOperationalLogRecord`, `SdkMeasurementLogRecord`, `SdkMeasurementOperation` and `SdkMeasurementStage` are removed. `SdkLogLevel` is renamed to `LogLevel` and its values are now lowercase, such as `"info"`. The `All` and `None` values are removed, and `level: "silent"` replaces `None`. `SdkLogRecord` is renamed to `LogRecord`, which has a new shape.
    Clients now print startup, readiness, connection loss and shutdown at Info by default. Set `level: "warn"` to print only problems.
    The Effect API's `MessageCacheOptions<E, R, M>` is now `MessageCacheOptions<M>`, because cache callback failures go to the client's `onError` rather than a cache-specific hook

- abb5d3f: Add `WebhookType` and the `IncomingWebhook`, `ChannelFollowerWebhook` and `UnknownWebhook` shapes to both APIs. Received metadata now requires a kind and preserves future numeric kinds as `type: "unknown"` with `rawType`

    Bot clients can rename, move or delete follower webhooks but cannot change their avatars. Deleting a follower webhook stops its channel following the source. Optional frozen `sourceGuild` and `sourceChannel` snapshots reflect source visibility to the original creator, and their absence does not prove deletion

    Webhook metadata no longer carries tokens. The `CreatedWebhook.webhook` field and webhook-client `fetch` and `edit` results now use `IncomingWebhook`, and creation requires a valid incoming token before returning credentials

### Minor Changes

- 2c9dfde: Behavior change: A channel write no longer clears the whole channel cache. A write to a cached channel removes only that channel, plus its cached threads when the write deletes the channel or converts its type, and its cached forum posts that apply a tag the write removes, as `channels.deleteForumTag` and a `channels.edit` with `availableTags` can, because Fluxer drops removed tags from posts without a thread update. Removing tags also stops pending reads from storing that forum's posts, while other pending reads by ID and reads of other communities still store what they return. A write to a category, and a write that names a community, such as `channels.create`, `channels.reorder` or `guilds.leave`, removes only that community's cached channels. A write to a channel the cache does not hold still clears every cached channel. Code that relied on the full clear can call `client.cache.clear("channels")` after the write

    Behavior change: A `guildChannelUpdate` event for a forum or media channel now removes the channel's cached posts that apply a tag missing from the update's `availableTags`, because Fluxer removes a tag through that update alone and drops it from posts on read. Fluxer gives each new tag a new ID, so posts whose tags all remain stay cached. Every such update also stops pending reads from storing that forum's posts, because a read of the forum can store its new tags before the update arrives. Other pending reads by ID and reads of other communities still store what they return, so an update in one community does not keep an unrelated read from filling the cache, while a pending read of the updated channel's own community stores nothing, as after any channel update

    Behavior change: A `guildChannelUpdate` event for a text or announcement channel now removes that channel's cached threads whose type the channel's type cannot hold, because Fluxer retypes a converted channel's threads and sends no thread update for archived ones. This works whether the channel was cached before the update or not, and after a read already stored its new type. Every such update also stops pending reads from storing that channel's threads, while other pending reads by ID and reads of other communities still store what they return

    Behavior change: A shard's first session now releases its communities' cached snapshots, as every later new session already did, and stops pending reads from storing them. Community, member, role, emoji, sticker and channel snapshots read through REST before connecting no longer outlast the first READY, because the events between that read and the session were never received. The release happens as READY arrives, before the communities Fluxer then sends again through `guildCreate`, which refill the community, role, emoji, sticker and channel caches. This also fixes later new sessions, which until now could release those communities after they arrived, leaving the caches empty until each community was read again. Read again after connecting to keep other snapshots, such as members. A saved session resumed through `sharding.sessions` is not a new session and keeps them

    The new `roles.getAll(guildId)` method returns every cached role of a community, including everyone and ordered like `roles.fetchAll`, or `undefined` unless the cache knows the list is complete. A `guildCreate` event makes it complete, as does an uncontested `roles.fetchAll` read that finishes while the community's shard is connected, because only role events keep the list current. A full read that finishes while the community's shard is disconnected therefore does not make the list complete, while a list that was already complete stays complete through a recovery that resumes the session. Role create and update events keep it complete. Removing any of its roles, a new session for its shard and every successful role write by the bot, including create, edit and reorder, or one whose outcome is unknown, make it unknown until the next `guildCreate` or full read. The `roles` cache limit counts the roles of every community together, so a bot in many communities needs a larger `maxEntries` to keep complete lists

    The new `members.getSelf(guildId)` method returns the bot's own cached member of a community, or `undefined` when it is not cached or the bot's account ID is not yet known from READY or a `members.fetchSelf` result. With `cache.members` enabled, each `guildCreate` now stores the bot's own member. The `guildCreate` events sent while a session starts list member accounts by ID only, so the SDK completes the bot's own member from READY's account and leaves out the others. A `guildCreate` sent after startup, such as for a community the bot joins or one that becomes available again, lists complete members, and the SDK stores all of them, which are the bot's own and those in voice channels

    The new `ShardState.sessionEpoch` field identifies a shard's current gateway session. It is 0 until the shard first starts a new session in this client, so a process that resumes a saved session after a restart reports 0 until that shard next starts a new session. It changes, without repeating, whenever the shard starts a new session, including after a move to a larger plan. A Resume keeps it. A changed value means that shard's community events may have been missed, and Fluxer then sends each community again through `guildCreate`. It is the shard's current value, so an event still waiting in a handler's queue can already see a newer one

    The new `EventContext.sessionEpoch` field gives the receiving shard's `sessionEpoch` when the client accepted the event, so an event received before a new session keeps its earlier value even when its handler runs after the new session started. Compare `context.sessionEpoch` per community, not per shard, because one shard serves many communities. Events delivered through the testing entry points carry the epoch of the test gateway's session in the same way

    The new `context` field of `BotEventContext` gives each `runBot` event handler, in both APIs and in bots run by `createTestBot`, the same `EventContext` that a `client.on` handler receives, so a `runBot` bot can compare `context.sessionEpoch` per community as well

- 321d8bb: The `commands` namespace has two new helpers in both APIs, and the quoted parser and its rejections changed. The new `commands.suggest(name, candidates)` function returns the candidate closest to a misspelled name, using the rule behind the `suggestion` of `CommandUnknownName`: Case is ignored, one edit is allowed for names of up to four characters and two for longer ones, an adjacent swap counts as one edit, and the earliest of equally close candidates wins. It returns `undefined` when none is close and for an empty name. It agrees with the router for its default case-insensitive matching when given the registered names of one level, while the router also considers aliases and reports the command's own name for a near alias. The new `commands.parseArgument(token, descriptor, options?)` function converts one word with any built-in argument descriptor except `custom`, using the router's own grammar. It returns the descriptor's value type, `undefined` for a rejected word, and the descriptor's `default` or `undefined` for a missing one. The new `CommandArgumentParseOptions` type carries `guildId`, which `member` descriptors need. Invalid input to either helper, such as a bad descriptor, a non-string name or candidates that are not an iterable of strings, throws `ConfigurationError` in both APIs, like other registration misuse

    `PrefixCommandParseRejection` and the `CommandParserRejected` outcome of `onUnmatched` have an optional `name`, the command name the parser read before it declined, as typed. The `commands.parseQuoted` parser sets it for an unclosed quote and a trailing backslash, a custom parser may set it, and the router passes it through, so a reply can say which command a syntax mistake was for. A name that is not command-name syntax is reported as a parser failure. Existing parsers and callbacks keep working, because the member is optional.

- 0f8a442: Add `defineBot` to the default and Effect entry points. It returns a bot's `runBot` options without the token unchanged, and keeps the types of command arguments and, in the Effect API, of handler errors and services. A module can then export the options for both `runBot` and `createTestBot`

    The starter bot in `examples/starter` now exports its options as `bot` with `defineBot`, answers `!ping` through the `commands` option instead of matching the message text, and starts only when Node.js runs the file. It now also answers `!ping` followed by more text or in other letter cases. The `fluxerly init` command writes these shipped files instead of its own copies, so the generated bot is the one the documentation shows, and its generated test imports `bot`. The repository examples, the quick start, the testing guide and the README use the same shape

- 5717638: Behavior change: The default `maxPages` of an iteration now grows with `maxItems`, so a caller who sets only `maxItems` gets up to that many items. It is the pages `maxItems` needs at the page size plus 100 spare pages for short pages and skipped duplicates, instead of a fixed 100. For example, `messages.iterateHistory` with `maxItems: 10000` and the default page size of 50 used to fail with `PaginationError` reason `pageLimit` after 5,000 items and now reads all 10,000. This applies to `iterateHistory`, `members.iterate`, `members.iterateSearch`, `guilds.iterate`, `auditLogs.iterate`, `iterateReactionUsers`, `iteratePins`, `threads.iterateMembers` and `messages.iterateSearch`, whose pages stay capped at Fluxer's 400-page ceiling. The default stays finite, so a server that keeps returning short pages still ends with `pageLimit`. An explicit `maxPages` is used as given, including a value above or below the new default, except that `messages.iterateSearch` never reads more than 400 pages. Code that relied on the old default to stop a long scan early can set `maxPages: 100`

    Behavior change: The `directMessages.open` and `directMessages.send` methods no longer clear every cached private channel when they start. A successful opening replaces only the cached snapshot of the channel Fluxer returns, because opening a conversation changes no other channel. The overlap rules change in detail. A read that started before the opening is still not stored. A read of another private channel that overlaps the opening can now stay cached, because the opening no longer clears the cache when it finishes. A conflict involving the returned channel evicts that channel, and a stale successful opening evicts only its own channel. A failed opening that was started still clears the direct-message cache, because its outcome may be unknown and no channel is known to evict. Invalid input, such as `open("bad")`, fails before the cache is touched and leaves it intact. Code that relied on the full clear can call `client.cache.clear("directMessages")` after the write

    The `PaginationError` hint for reason `pageLimit` now tells callers to set `maxPages` explicitly or lower `maxItems`, and to narrow the filters of a message search, which reads at most 400 pages. It no longer suggests a larger `pageSize`, because the default `maxPages` shrinks as `pageSize` grows

- 321d8bb: Three additions to the shared `errors` object and the `text` helper, plus two fixes.

    The new `errors.outcome(error)` function returns whether a failed request may have reached Fluxer, as `"notDispatched"`, `"rejected"` or `"unknown"`. It reads the `outcome` of any SDK error that has one and, for an Effect `Cause`, the least certain outcome of its failures. It returns `undefined` when the SDK cannot establish an outcome, such as for `CancelledError`, `SdkDefect`, non-SDK values and a `Cause` with a defect, an interruption or a failure without an outcome, so the caller applies its own policy. Only `"notDispatched"` shows that a write was not sent, so treat every other value, including `undefined`, as a write that may have applied and reconcile before sending it again. A `Cause` covers only the failures it kept, and Effect's concurrent `forEach` and `all` drop the reasons of siblings they interrupt, so for several concurrent writes check each item's own result, for example with `{ mode: "result" }`. Wrapping an SDK call in `Effect.timeout` yields only a `TimeoutError`, so use the operation's `timeoutMs` option to keep the outcome.

    The new `errors.isNotFound(error, resource?)` function is true for an SDK error with HTTP status 404, including a 404 that `messages.send` reports with reason `rejected`. Pass a `NotFoundResource` such as `"member"` or `"channel"` to also require Fluxer's matching `UNKNOWN_*` code. A 404 says only that the resource is missing, not why: Fluxer answers `UNKNOWN_CHANNEL` for a missing channel and also for message and reaction requests in a thread from a bot that is no longer in the community, while other requests from such a bot get a 403 `missingPermissions`. A 404 without a recognized code is true without a resource and false with one. Any other resource name throws `HelperError` with operation `errors.isNotFound` and the new reason `resource`. The `NotFoundResource` type is exported from both entry points.

    The new `text.truncate(content, { maxLength, suffix? })` function shortens text to at most `maxLength` UTF-16 units and ends it with `suffix` (default `"…"`) when anything was cut. It never splits a surrogate pair and does not trim or look for word boundaries. Invalid text or options throw `HelperError` with operation `text.truncate`. The `TextTruncateOptions` type is exported from both entry points.

    `ClientClosedError` gains `outcome`, an addition. A REST call ended by a closing client now reports how far it got: `notDispatched` when the client was already closed or the request was still queued, `rejected` when closure came while waiting out a 429 before a retry, and `unknown` when the request was in flight. The outcome is also recorded in `details.outcome`, and an `unknown` outcome adds a hint to check whether Fluxer applied the change before repeating it with a new client. Closures that are not a REST request, such as gateway commands, collectors, waits, counts, member chunks, downloads and connecting, keep `outcome` as `undefined`. The preparation steps of a message send, namely opening a direct message and uploading attachments, count as not sent for the message, so a closure during them reports `notDispatched` for the message request even if the earlier step took effect. A closure that cuts off a read records `details.read` and gets no hint to check for an applied change. The POST reads `messages.search`, `members.search` and `attachments.refreshUrls` count as reads in a closure and in their other failures, so their network and timeout failures are now retryable by `errors.isRetryable`. An OAuth request that closure cuts off in flight still fails with `OAuthError` reason `network` and outcome `unknown`, and a closure during OAuth instance discovery now reports `notDispatched`. A message cleanup closed while a batch waits out a rate limit now reports that batch's `rejected` outcome instead of `unknown`, and a closure between batches already reported `notDispatched`. The constructor takes an optional `{ outcome, read }` object, so existing `new ClientClosedError()` calls are unchanged.

    Partitioned `inviteCreate` handlers now order events per community. They previously ignored the invite's nested `guild.id` and `channel.id`, so every invite shared one key and ran one at a time. With `partition: "guild"`, invites of different communities run side by side while one community's invites stay ordered, and a group invite without a community is keyed by its channel.

    The embed input documentation now states Fluxer's limit of 6,000 characters of combined embed text per message. The SDK does not check it locally, and exceeding it fails remotely with reason `rejected` and an `invalidFormBody` API error.

- 78579fe: Add `messages.fetchHasReaction` to both APIs. It answers whether one user currently has a given reaction on a message, with one request and no cache, so bots with reaction roles, verification or voting can recheck a reaction after being offline. A deleted or unavailable message fails instead of answering false
- b1b9d72: Fields that Fluxer documents on gateway events and the SDK used to drop now reach handlers, in both APIs

    A `messageCreate` event carries `mentionedHere`, `channelType` and `nicknames`, and the `messageFields` option accepts them. They are set only on a created message, so `messageUpdate` events, REST reads and the message cache never carry them, and a cached message never mixes them with a later update. Fluxer sends the here mention only as `true`. The channel type is Fluxer's number, kept as received, with 1 for a direct message and 3 for a group direct message. The nicknames of a group direct message are a frozen object keyed by user ID, like `DirectMessageChannel.nicknames`. A value of the wrong type rejects the created message, like `mentionedEveryone`

    A `messageDelete` event carries `member`, a new frozen `DeletedMessageMember` that is a `GuildMember` without `username` and `isBot`, because Fluxer removes the member's user. It is left off when Fluxer sends none, when the deletion names no community or author, and when it cannot be read, which never costs the event and logs nothing because no cache is involved. The member cache does not store it

    Voice states from `voiceStateUpdate`, `voiceStateSnapshot` and the call events carry `isE2eeCapable` and `isPeerToPeer`, which read `false` when omitted, and `version`, which is absent when Fluxer sends none. Behavior change: A voice state whose `e2ee_capable` or `p2p` is not a boolean, or whose `version` is not a non-negative integer, is now rejected like the other malformed voice state fields

    A `guildCreate` event carries `memberCount`, `onlineCount` and `joinedAt` as Fluxer reported them when it delivered the event. They are optional because the SDK keeps accepting a body without them, and a value of the wrong type rejects the event. The guild cache does not store them, so `guilds.fetchCounts` remains the way to read current totals

    The testing entry points' `WireMessage` accepts optional `channel_type`, `nicks` and `mention_here`, so `fixtures.message({ channel_type: 3 })` emits a created message in full

- 8b70a5c: `GuildFeatureToggles.VisitsEnabled` lets `guilds.edit` keep community visits on. Fluxer now enables `VISITS_ENABLED` for new communities and removes every toggleable feature that a `featureToggles` list leaves out, so an edit without it turns visits off and ends current visits. Before this, the SDK rejected `VISITS_ENABLED` locally, so every `featureToggles` edit turned visits off
- f0f217a: `ResolvedInstance` has a new `discoveryEnabled` flag, in both APIs, that reports whether the instance has community directory discovery switched on. Fluxer documents a missing flag as enabled, so it reads `true` when the instance omits it. While it is `false`, the discovery namespace's `search`, `apply`, `edit` and `withdraw` fail with reason `rejected`, HTTP 400 and `details.providerCode` `DISCOVERY_DISABLED`, while `fetchStatus` and `fetchCategories` still answer, and `fetchStatus` then reports `eligible` as `false`. The value is read once when the client resolves the instance. Behavior change: A discovery document whose `features.discovery_enabled` is present but not a boolean is now rejected as a protocol failure, like a malformed `presigned_attachment_uploads`
- 7611ba6: Behavior change: `messages.keepTyping` now returns the task's own result when a later typing refresh fails. Before, the default API returned `Err` with the typing failure even when the task succeeded, which lost the task's value, and the Effect API combined the refresh failure with the task's `Cause`. Now a refresh failure stops the refreshes without interrupting the task, and it logs one Warn record with the new code `rest.typingRefreshStopped`, whose `fields.channelId` names the channel and whose `error` holds the typing failure. A task that succeeds returns its value, and a task that fails returns only its own failure. A refresh stopped by client closure is not logged. The first typing request still has to succeed before the task starts, and its failure still fails the call. A defect in the refresh work still surfaces as `SdkDefect` in the default API and in the `Cause` in the Effect API

    Code that relied on the `Err` or the combined `Cause` to learn about a failed refresh should read the `rest.typingRefreshStopped` record from the logging sink instead.

    Before, client closure during the task also returned `ClientClosedError` (`Err` in the default API, `Fail` in the Effect API), and now the task's own result is returned. Code that detected shutdown that way should watch the client's `state` or `observeState` instead

- c892c2c: Both `Client` interfaces have a new read-only `lastReceipt` property: The receipt of the most recently accepted event, as `EventContext.receipt` numbers events, or 0 before the first. It is read live and counts every accepted event, whether or not a handler receives it. Work that is not an event, such as a timer or a command's follow-up, can record it when it starts and treat any event with a larger receipt as newer, for example to drop a result that a later edit made stale. Under a supervisor each child process numbers its own events, so values from different processes cannot be compared
- 470983c: The member that Fluxer attaches to community events now reaches handlers. The `member` field of `messageCreate` and `messageUpdate` messages, of `messageReactionAdd` and `messageReactionRemove` reactions, and of `typingStart` notices carries the author's or actor's `GuildMember`, read from the community's current state when Fluxer sends the event. A message's member is completed with the author's username and bot flag. The field is absent on REST reads, direct messages, webhook messages, users who left the community, `messageDelete` events (Fluxer sends no username there) and batch or clear events. The `messageFields` option now accepts `member`, and the message cache keeps messages without it, so read it in the handler

    A member that Fluxer sends in a form the SDK cannot read, including a reaction or typing member without the user's name, is left off the event and the event still arrives. This differs from voice states, which reject the whole voice state

    Behavior change: With `cache.members` enabled, these events also store their member in the member cache, whichever `messageFields` the client selects, so `members.get` answers for an author without a REST read. A member that cannot be read removes the account's cached member and logs `gateway.memberSkipped`, because the cached copy may now be stale. An event rejected as malformed that carried a member removes the account's cached member too, or the community's cached members when the event does not identify the account, or every cached member when it does not identify the community either. The exception is that a reaction or typing member without the user's name is completed from the member already cached. The cache still requests no extra gateway dispatches, and a voice state's member is still never stored because it can lag behind role edits

    The testing entry points' `WireMessage` accepts an optional `member` without its user and guild ID, so `fixtures.message({ member })` emits a decorated message in tests

- b54fbd4: `client.on("messageCreate", ...)` handlers now run up to eight messages at a time by default in both the default and Effect APIs, matching `runBot` and the command router. Before, a `createClient` bot ran them one at a time, so one slow message handler stalled every later message, while a `runBot` bot did not. Handlers of other events still run one at a time unless `partition` is set, which also allows eight. Messages can now finish out of order, so a handler that must see them in order passes `{ concurrency: 1 }` for strict order or `{ partition: "channel" }` to keep each channel in order
- 18d4a84: Both entry points gain helpers for Fluxer's permission overwrite rules, one call for a member's permissions in every channel, error helpers for retry waits, and an arrival number on every event

    The new `permissions.fetchChannels(target, options?)` method returns one member's permission bits in every channel of a community. Pass the bot's own ID from `client.users.getSelf()` as `userId` to see what the bot can do in each channel. It always reads fresh: The guild, the member, the roles and the channel list, once each and under one deadline. It then calculates each channel locally, the same way as `permissions.calculate` and `permissions.fetch`. The result is a frozen array of frozen `ChannelPermissions` entries (`{ channel, permissions }`), in the order Fluxer lists the channels

    Fluxer lists only the channels the bot can view, and no threads, so call `permissions.fetch` with a thread's ID for one. The `options` are the plain `RequestOptions`, without `preferCache`, because no cache holds a complete channel list. Failures use `GuildOperationError` with the new operation `permissions.fetchChannels`, and errors from the reads keep their own type. A listed channel that arrives without its permission overwrites fails as it does in `permissions.fetch`, with reason `response`, outcome `"unknown"`, `details.read` and `details.channelId`

    The new `permissionBits.refusedGrants(current, next, held)` helper returns, as a bigint, the bits Fluxer would refuse in an overwrite change. Unless the bot has Administrator, it can allow, or stop denying, only permissions it has in the channel, and Fluxer answers `missingPermissions` for the rest. Pass the overwrite's current `allow` and `deny` as `current` and the new ones as `next`, with `undefined` for no overwrite, so a removal passes `undefined` as `next`. Pass the bot's permission bits in that channel as `held`. The helper returns `0n` when `held` includes Administrator, and invalid input throws `HelperError` with operation `permissionBits.refusedGrants`

    The documentation of `channels.create`, `edit`, `reorder`, `setPermissionOverwrite` and `removePermissionOverwrite` now states this rule for each method. Their missing-permission hints name the channel that Fluxer checks and point to the helper

    The new `permissionBits.sameOverwrites(first, second)` helper compares two overwrite lists as Fluxer does: The same target IDs and, for each, the same type, allow and deny, in any order. Fluxer copies a category's overwrite change to every child whose overwrites equal the category's, with no way to opt out, so compare the children with the category before changing it. A list that is not valid, or that names a target ID twice, throws `HelperError` with operation `permissionBits.sameOverwrites`, because Fluxer rejects duplicate IDs on write

    The new `errors.retryAfterMs(error)` function returns how many milliseconds an SDK error says to wait before a retry, read from the `retryAfterMs` of any operation error or `RateLimitError`. For a `ShardConnectionError` it returns the wait of the failure that stopped its shard, and for an Effect `Cause` the longest wait among its failures. It returns `undefined` for an error without a usable wait and for any other value, and never throws

    The `errors.isRetryable(error)` function now also accepts an Effect `Cause`, as `errors.outcome` does. It is true only when the `Cause` has at least one reason and every reason is a retryable failure, so a defect, an interruption or an empty `Cause` gives `false`

    `EventContext` has a new `receipt` field that tells which event arrived first. The client numbers each event when it accepts it, starting at 1 and counting across all of its shards in the order events arrive. Every handler of an event sees the same number, and events decoded from one frame, such as `guildCreate` and its `voiceStateSnapshot`, get consecutive numbers in dispatch order. Handlers of one community can run out of order because of concurrency, partitions or `partitionReady`, so compare receipts to tell which event came first. Under a supervisor each child process numbers its own events

    A validation error with Fluxer's code `INVALID_URL_FORMAT` now has an SDK explanation in its details. Fluxer sends this code for a URL field it does not accept, such as text that is not an http or https URL, a URL with a user name or password, or a host without a top-level domain

    `AuditLogActions.MemberRoleUpdate` now documents the shape Fluxer records: A change with the key `roles` whose `oldValue` and `newValue` are the member's full role ID lists, so the added roles are those in `newValue` that `oldValue` lacks. A `MemberUpdate` entry that changes roles carries the same change

    `TestDisconnectOptions` has a new `endSession` option, default `false`, in both testing entry points. With `endSession: true`, the test gateway forgets the shard's session before `disconnect` closes the connection, so the client's Resume gets Invalid Session and the client identifies a new session. As after a real session loss, the shard's `sessionEpoch` increases, the next event's context shows the higher value, and the cache release and new-session handling run. Use it with a recoverable close code, because a fatal code still ends the client. A value that is not a boolean throws `ConfigurationError`, and the native `disconnect` dies with it

    Without `endSession`, a disconnect resumes the same session after every recoverable close code, including 4007 (invalid sequence), because the SDK starts a new session after that code only when it closes a Resume attempt. `TestDisconnectOptions.code` now says this

- 80e4a00: Partitioned event handlers can now wait for a partition's own setup without holding a handler slot, and a full partitioned queue no longer lets a longer backlog take room from a shorter one. The `partitionReady` option of `client.on` and of a `runBot` event handler (`EventHandlerOptions`, `BotEventOptions`) takes the partition key, and in the default API a signal that aborts when the subscription stops, and returns a promise. In the Effect API it takes the key and returns an Effect that runs with the services available at registration. Before the first waiting event of a key starts, the SDK calls the hook, and the key's events stay in the queue until it settles while other keys keep starting. A hook that returns a plain value marks the key ready at once. Readiness is kept only while the key has waiting or running events, so the next burst after the key went idle calls the hook again, and hooks for different keys run at the same time, so the hook should be a cheap, idempotent check. A hook that throws, rejects or fails reports every waiting event of that key as a failure of its handler, and a later event calls the hook again. Held events count toward `maxPendingMessages`, `maxPendingBytes` and a draining shutdown. The option needs `partition` and otherwise fails with `ConfigurationError` whose `field` is `"partitionReady"`, a new member of the `ConfigurationError.field` union

    Dropped events are also counted per event name. `ClientCounters` has the new `eventsDroppedByEvent` member, which counts overflow, closed and collector drops and malformed dispatches whose type names exactly one event, and the `eventsDropped` reason totals are unchanged. Drops that have no known event name appear only in the reason totals, so the per-event sum can be lower. The metric `fluxerly_events_dropped_total` gains an `event` attribute where the event name is known, next to `reason`

    Behaviour changes to know about:

    - A partitioned handler with `overflow: "dropOldest"`, which is the default for `client.on` and `runBot`, now drops from the longest backlog instead of the oldest waiting event overall. The backlog of the arriving event's key counts the arriving event. When another key has a longer backlog, that key loses its oldest waiting event, with ties going to the key whose oldest waiting event is oldest. Otherwise the arriving event's own key loses its oldest waiting event, or the arriving event itself when that key has none waiting, and this repeats until the arriving event fits. When the arriving event would be discarded anyway, it is the only event discarded. Under `maxPendingBytes` the choice follows the number of waiting events, not their sizes. The Warn record, counters and policy field are the same, but a handler that relied on the globally oldest event being dropped, or on every partition losing events in arrival order, sees different events dropped. Partitioned `commands` delivery follows the same rule. Handlers without a partition and the policies `dropNewest` and `stop` are unchanged
    - The partition function now runs when an event is received, instead of when the handler first considers it, so a slow partition function runs on the gateway callback. A throwing function still reports that event's handler as failed

- 989089a: Command routers can now wait for a partition's own setup before its commands run. The `partitionReady` option works for `router.attach` and for the `commands` option of `runBot` and `createTestBot` (`BotCommandsOptions`), in both APIs, with the same rules as the `partitionReady` option of `client.on`. Before the first waiting message of a key starts, the SDK calls the hook, and the key's messages stay in the queue without using a command slot until it settles, while other keys keep running. The option needs `partition` and otherwise fails with `ConfigurationError` whose `field` is `"partitionReady"`. A hook that fails reports each waiting message of that key to the `onError` option of the commands, and those messages run no command

    Behavior change for command routers that have an `onError`: A failing `partitionReady` hook, a throwing `partition` function and an overflow report of the router's subscription now reach that `onError`, in arrival order with the command failures. Before, a throwing `partition` function and an overflow report went to the client-level `onError` or the log, so a bot that replied from `commands.onError` stayed silent. A router without its own `onError` is unchanged

    In the Effect API the hook returns an Effect, and its required services are added to the requirements of `runBot` and `createTestBot`, which gain a trailing type parameter for them, and `BotCommandsOptions` gains a fifth one

- 321d8bb: Permission and role helpers now cover cache-first reads, role rank, timeouts, partial overwrite changes and readable permission names, in both entry points. The `permissions.fetch` method takes `preferCache: true` (`PermissionFetchOptions`) to use enabled caches for the guild, member, roles, channel and a thread's parent and fetch only what is missing, while the default stays a fresh read. The `hierarchy.highestRole(member, roles)` and `hierarchy.canManageRole({ guild, actor, role, roles })` helpers (`RoleManagementInput`) check rank from held snapshots, and `members.timeoutState(member, { now })` reports `"none"`, `"active"` or `"unknown"` from `communicationDisabledUntil`. The `permissionBits.patchOverwrite(current, { allow, deny, inherit })` helper (`OverwritePatch`) changes named permissions of an overwrite and keeps every other bit, and `permissionBits.label(name)` returns Fluxer's English name for a permission

    Behaviour changes to know about:

    - Missing-permission hints and the `requirePermissions` guard denial now use Fluxer's labels instead of identifiers or split identifiers, such as "Manage community" instead of "Manage Guild" and "ManageGuild", "Use voice activity" instead of "Use Vad" and "Time out members" instead of "Moderate Members". Code or tests that match this text must change. The `details.requiredPermissions` field still holds `Permissions` keys
    - The `requirePermissions` guard now decides through `permissions.fetch` with `preferCache`, so it shares one deadline for its reads. The command is denied only when the channel's permissions cannot be confirmed, meaning Fluxer sent a channel without its permission overwrite list, and the reply is "This command cannot confirm this channel's permissions", replacing "This command cannot check permissions in this kind of channel". Code or tests that match this text must change. Every other failure still fails the command
    - A fetched community channel that is not a thread and comes without a permission overwrite list fails `permissions.fetch` with reason `response` on both paths, because Fluxer sends the list as an empty list when there are no overwrites. The failure has outcome `"unknown"` as other unusable responses of a read do, records `details.read`, `details.channelId` and `details.responseField`, and carries a hint. A cached channel without the list is fetched again. With `preferCache`, a closing client now fails a cache lookup with `ClientClosedError` outcome `"notDispatched"`, as fresh reads do
    - The `channels.removePermissionOverwrite` comment now says that Fluxer requires `ManageRoles`, and a bot without Administrator can remove only an overwrite whose denied permissions it has all of

- c892c2c: Handlers of an update or delete event now receive the cached value from before the change, as `previous` on the `EventContext` that `client.on` handlers, `runBot` handlers and event middleware receive in both APIs, so edit and deletion logs can show what changed. The `messageUpdate`, `messageDelete` and `messageDeleteBulk` events read the message cache, `guildMemberUpdate` and `guildMemberRemove` the member cache, `guildRoleUpdate` and `guildRoleDelete` the role cache, `guildChannelUpdate`, `guildChannelDelete`, `threadUpdate` and `threadDelete` the channel cache, and `guildUpdate` and `guildDelete` the community cache. The snapshot is the frozen value the client's own cache held just before it applied the event, never fetched. A `messageDeleteBulk` snapshot is a frozen list of the messages the cache held, once each in the order of the event's `ids`, because Fluxer sends only IDs for a bulk deletion. It is `undefined` when that cache category is not enabled, the cache never saw the entity, or the entry expired or was removed, and for every other event. A write through an SDK resource method updates the cache too, so the event after it can hold the written value, or `undefined` where the write removed the entry, instead of the value from before the write. A queued event keeps its snapshot in memory until its handler runs or the event is dropped, and `maxPendingBytes` does not count it. The test clients deliver it the same way when their cache option is enabled

    The new `PreviousSnapshots` interface lists the snapshot type per event, and the new `PreviousSnapshot<K, M>` type gives the type of `previous` for one event. `EventContext` now takes optional type parameters for the event and message type, and `EventInvocationOf.context`, `BotEventContext.context` and the `client.on` handler's context are typed for their event. A helper that takes a plain `EventContext` still accepts any handler's context, including one from a client with `messageFields`, and a context built by hand, such as in a unit test, can leave `previous` out

- ab97759: The `ratelimit.wait` and `ratelimit.deadline` log records and the `rateLimit` observation now repeat what a 429 response sent about the limiter that answered it. Log records carry these values in `fields`, and `RateLimitObservation` has them as optional members: `scope`, `bucket`, `limit`, `remaining` and `resetAfterSeconds` from the `X-RateLimit-Scope`, `X-RateLimit-Bucket`, `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset-After` headers, `retryAfterHeaderSeconds` from a numeric `Retry-After` header, and `retryAfterSeconds` and `bodyGlobal` from the body's `retry_after` and `global` members. Each value is present only when the response sent it in the expected form. A `ratelimit.deadline` record for a request refused before sending, behind a known pause, has none. Waits, retries and the existing `global` value are unchanged
- d63165f: Roles can have icons. `GuildRole` now has `icon`, the image's hash, next to `unicodeEmoji`, and `assets.roleIcon` builds the image's URL. `RoleCreate` and `RoleEdit` take `icon`, an image data URI, and `unicodeEmoji`, where null removes the icon and setting one replaces the other. `RoleCreate` also takes `iconSourceRoleId` to copy another role's icon. The input fails locally when it sets an image together with an emoji or a role to copy from, and the everyone role accepts neither field
- cd412ec: Behavior change: `text.truncate`, `text.split` and the pages of `router.help` now cut at a grapheme boundary, as `Intl.Segmenter` defines it, so a visible character stays whole. Before, they kept the two UTF-16 units of a code point together but could cut inside a character made of several code points, such as a flag, a skin-tone emoji, a joined emoji, a base letter with combining marks, or the pair "\r\n". For example, `text.truncate("aaaaaaaaa🇩🇪", { maxLength: 11, suffix: "" })` returned `"aaaaaaaaa🇩"`, half a flag, and now returns `"aaaaaaaaa"`. A piece or truncated result can now be shorter than `maxLength` and never longer, and the newline and whitespace preferences of `text.split` only choose positions between characters

    `text.truncate` keeps whole characters only. When the first character does not fit before the suffix, it returns the suffix alone, so `text.truncate("🇩🇪x", { maxLength: 4 })` now returns `"…"` instead of half a flag, and a letter with more combining marks than fit is dropped entirely. `text.split` still cuts a single character that is longer than the limit between code points, because it must advance, and it still throws `HelperError` when the limit cannot hold one code point. Joining the pieces of `text.split` still reconstructs the input exactly, except that each lone surrogate becomes U+FFFD

    No code change is needed unless a caller relied on a cut inside a character, or on a result of exactly `maxLength - suffix.length` units of text

- 419fb51: The `text.truncate` and `text.split` helpers now replace each lone surrogate with U+FFFD (�) instead of throwing `HelperError`. Ordinary code can create one, for example `slice` can cut an emoji in half, and Fluxer refuses a message that contains one, so a bot's text helper no longer fails on it. The replacement has the same length, so `maxLength` still holds, and `text.split` pieces join to `content.toWellFormed()`. A code path that relied on the error can check `content.isWellFormed()` first. A suffix that is not well-formed still throws, and so does text that is not a string
- a47b104: The package installs a `fluxerly` command. Running `npx --no fluxerly agents`, `pnpm exec fluxerly agents` or `bunx --no-install fluxerly agents` in an application's folder copies the SDK's rules for coding agents into its `AGENTS.md`, which coding agents read automatically, and records the installed SDK version. Running it again replaces only that section, and a broken section marker stops the command without changing the file

    The agent guide at `agents/AGENTS.md` starts with those rules, includes the starter bot and a Result check, and lists patterns that do not exist in Fluxerly. The package's entry points name the guide in their overview

- abb5d3f: Add `channels.follow`, `channels.fetchFollowerStats`, `messages.publish` and `messages.fetchCrosspostSource` to both APIs for announcement-channel follows, follower counts, message publishing and public source-community lookups. Follow results identify the source channel and the created follower webhook, which can be deleted to stop following. After publishing, the cached source is updated and copies enter the cache only when they arrive. After an unknown outcome, the SDK drops the source from the cache and does not publish again

    The `errors.apiCode` helper now names announcement, follow, conversion, publishing and published-message editing rejections, such as `invalidFollowTargetChannel`

- c4f4f49: Add `ownerId` to the result of `client.application.fetch()` in both entry points, the decimal user ID of the account that owns the bot's application. The result keeps no other owner details, and a response without a valid owner ID now fails with `BotApplicationOperationError` and reason `"response"`.
  `guards.ownerOnly()` called without IDs now allows only that owner. The first invocation reads the owner with `application.fetch`, and the guard keeps the ID for the client's lifetime. A failed read keeps nothing and fails the command, and the next invocation reads again. Explicit owner IDs work as before, and an `undefined` argument still throws `ConfigurationError`
- 7733b23: A client logs one `lifecycle.connected` record once every shard it owns is connected, such as `Connected to Fluxer as MyBot in 3 communities`. When the bot owns every shard and is in no community, the record is a Warn that includes the bot's installation link

    Loading any entry point on a Node.js version older than 24.15 throws an error that names the required and the found version, instead of failing later with an unrelated error

    Several configuration errors explain the likely fix:

    - An event named `ready`, `clientReady`, `onReady` or `connected` points to the connected record, the `setup` option of `runBot` and `client.connect()`
    - An unsupported command argument type suggests the supported type it most likely meant, such as `text` for `string`, and lists every supported type
    - A missing bot token mentions `node --env-file=.env bot.js`, the current folder and a `.env` file saved as `.env.txt`
    - A command definition placed next to `prefix` in the `commands` option of `runBot` is explained as belonging in the inner `commands` object, an unknown key there lists `commands` and `onError` among the supported keys, and a missing `prefix` is reported as required

- 139f4dc: Add atomic keyed command batches with per-command argument inference, plus command-context reply helpers that bind the incoming message and handler cancellation
- 3d68f4d: The `client.cache.onChange` method now bounds the work each listener can hold, in both APIs. A listener whose calls never finished, such as one returning a promise that never settles or an Effect that never ends, kept one unfinished call per cache change without limit. A listener now has at most `concurrency` unfinished calls, 256 by default, and up to `maxPendingChanges` later changes, also 256 by default, wait in the order they were applied. A change arriving beyond that drops the oldest waiting change, logs a `cache.changesDropped` Warn with the observer's new `id` and how many changes it has dropped, and counts the drop in `diagnostics().counters.cacheChangesDropped`. Both limits go in the new optional second argument, `CacheObserverOptions`, and `{ concurrency: 1 }` handles changes one at a time in order. A limit that is not a positive safe integer, or an unknown key, throws `ConfigurationError` in the default API and dies with it in the Effect API. A synchronous listener finishes each call before the next change, so the limits never delay or drop its changes. Shutdown does not wait for unfinished listener calls, so changes still waiting at shutdown, including its final clears, are dropped and recorded the same way
- 7733b23: Add `client.cache.onChange(listener)` to observe changes to the client's local caches as `{ kind, op, key }` records, where `op` is `set`, `delete` or `clear`.
  Every cache kind reports stored and replaced entries, removals including expiry and capacity eviction, and whole-kind clears from `cache.clear()`, connection gaps of unknown scope and shutdown.
  Keys use decimal IDs, such as `channelId:messageId` for messages and `guildId:userId` for members.
  Changes are delivered in applied order after the cache work that produced them, a failing listener is reported as a cache failure, and no change is recorded while no listener is registered
- 3d68f4d: Each category in `client.diagnostics().caches` now keeps running totals since the client was created, in both APIs. The `hits` and `misses` values count local lookups such as `client.messages.get`, including lookups the SDK makes itself, and the `evictions` value counts entries the cache removed on its own, with `capacity` for room within `maxEntries` or `maxBytes` and `expiry` for entries older than `maxAgeMs`. Removal by events, writes, `cache.delete`, clears, connection gaps or shutdown is not counted, and a disabled category reports zero
- 7755411: The `client.cache.clear(kind)` method now releases a single cache kind, and the new `client.cache.delete(kind, key)` removes one entry by the key format that `cache.onChange` reports, such as `guildId:userId` for members or `channelId:messageId` for messages. Both work in the default and Effect APIs, run synchronously and report a `clear` or `delete` change to `cache.onChange` listeners. Reads already in flight cannot restore what was removed. An invalid kind or key throws `ConfigurationError`, whose `field` is `kind` or the new value `key`
- 7733b23: Add the `callCreate`, `callUpdate`, `callDelete` and `entranceSoundPlay` events for Fluxer's CALL_CREATE, CALL_UPDATE, CALL_DELETE and ENTRANCE_SOUND_PLAY dispatches, with frozen `CallCreate`, `CallUpdate`, `CallDelete` and `EntranceSoundPlay` payloads.
  Call participants use `CallVoiceState`, which omits Fluxer's internal voice routing fields.
  A malformed dispatch of these types is skipped and counted like other malformed events, without clearing any cache
- 1afd073: Preserve provider-supplied guild context as optional `guildId` on `messageDelete`, `messageDeleteBulk` and `channelPinsUpdate` payloads through both APIs. No channel lookup or cache inference is added, and omission does not establish that the event came from a private channel
- c4f4f49: Add `fluxerly init`, which writes a JavaScript, TypeScript or Effect starter bot into the current folder. In a terminal it asks which starter to write, with JavaScript as the default. The `--template js|ts|effect` option chooses without asking, and without a terminal or the option it writes the JavaScript starter. An unknown template prints the usage, writes nothing and exits with status 1.
  Each starter writes a `package.json` with `start` and `test` scripts that run without a build step, the bot with the starter's `!ping` handler, a test that talks to the bot through `say` from `@neontechspace/fluxerly/testing` or, for Effect, `@neontechspace/fluxerly/effect/testing`, `.env.example` and its copy `.env`, a `.gitignore` for `.env` and `node_modules`, and the `AGENTS.md` that `fluxerly agents` creates. The TypeScript and Effect starters write `bot.ts` and `bot.test.ts`, which Node.js runs directly, and a strict `tsconfig.json` for editors and a `check` script that runs the compiler.
  It replaces no file. When any of these files other than `.env` and `.gitignore` exists, it lists them and writes nothing. An existing `.env` is kept, and an existing `.gitignore` gets only its missing `node_modules` and `.env` lines.
  It then installs the SDK, Effect for the Effect starter, and TypeScript 7 and the Node.js types for the TypeScript and Effect starters, with the package manager that ran it, npm, pnpm or Bun, and prints the next steps with that manager's test and start commands and, for those two starters, its type-check command. The `--no-install` option skips the install and prints the install commands instead, for offline or CI use. A failed install keeps the written files, prints the install commands and exits with status 1
- 7733b23: Add the `observe` client option to export metrics and traces from either entry point to any monitoring system.
  The observer receives one frozen `Observation` for each finished REST request attempt, with its method, route template, status, duration and attempt number, each rate-limit wait, each reconnection attempt, each resumed session, and each finished handler or command invocation, with its duration, outcome and the error name and code of a failure.
  Observations never contain tokens, payloads or message content, and route templates replace IDs with placeholders.
  The observer runs synchronously and independently of the logging settings. An observer that throws is counted in `diagnostics().counters.sinkFailures` without changing SDK work. The Effect API keeps its Effect metrics and spans and calls the same observer
- cae766a: The new `client.schedule` method runs a task once after `delayMs` or repeatedly with `intervalMs` between runs, owned by the client's lifetime in both APIs, so a `runBot` command, handler or `setup` can start delayed or repeating work without keeping a command slot busy or leaving a timer behind. It returns a `ScheduledTask` whose `close()` cancels later runs. The `delayMs` value is 0 through 2,147,483,647 and `intervalMs` 1 through 2,147,483,647, and a repeating task first runs after `intervalMs` unless `delayMs` is set. Invalid options throw `ConfigurationError` in the default API and die with it in the Effect API. The default API takes a function that receives a cancellation signal, and the Effect API takes an Effect that keeps the caller's services and gets a Scope of its own for each run. Each failed run is reported to the client-level `onError`, or logged at Error with the new code `lifecycle.taskFailed` under the new failure kind `task`, and a repeating task keeps its schedule after a failure. A draining shutdown, including a requested `runBot` stop, lets running tasks finish within `drainMs` and counts them in the drain records' new `tasks` field, and every shutdown cancels the rest, counting the tasks it cut short in one `lifecycle.tasksCancelled` Info record. The test kit's `idle()` and `say` in both APIs also wait for scheduled task runs in progress, while a task still waiting for its time does not hold them up. Scheduling after shutdown began throws `ClientClosedError` in the default API and dies with it in the Effect API. The test clients treat a failed task run without an `onError` hook as an unhandled failure. Tasks are kept in memory only. The commands guide's reminder example now schedules its reply instead of waiting inside the command, and the bot lifetime guide explains scheduled tasks
- 7733b23: Command contexts in both entry points gain `help(options?)`, which builds help pages from the router that matched the command, so a `help` command works in the keyed `commands` object of `runBot` without a reference to the router.
  The prefix defaults to the one the invoking message used and the page length to 2,000 UTF-16 code units. The other settings match `router.help`, and the new `CommandContextHelpOptions` type describes them. For example: `help: { execute: ({ help, reply }) => reply(help()[0] ?? "No commands") }`
- ce65b67: The `client.logging.configure` method now accepts `debug` in both APIs, so Debug output can be changed while the client runs, including output turned on by `FLUXERLY_DEBUG`. A `debug` value replaces the current Debug categories: `true` for every category, a list for those categories, and `false` or an empty list for none. An omitted `debug` keeps the current categories, while an omitted `level` or `categories` still returns to its default. `LogLevelSettings` gains the `debug` setting
- 7733b23: Make errors and log records say what went wrong and what is accepted. `HelperError` and `AssetUrlError` messages name the helper and the accepted form, for example `Helper operation format.userMention failed: IDs must be decimal strings from 0 through 9,223,372,036,854,775,807`, instead of `Invalid input for format.userMention`.
  `PaginationError` messages include the input explanation or what stopped the iteration, and the error carries a `hint`: The rejected path for invalid settings, raising `maxPages` for `pageLimit`, and retrying later for `cursorStalled` and `indexing`

    Input validation explanations name the field in words and state the accepted range with its unit, such as `ms`, `bytes` or `seconds`. Presence explanations name the field they describe, unsupported-field explanations list the accepted fields or the type that defines them, timeouts state their `ms` unit, and ban and timeout durations state their range in `ms` with the matching days or years.
    Connection, startup and shutdown records use full sentences, such as `Shard 1 lost its connection. Close code 4000 (UNKNOWN_ERROR): The gateway reported an unspecified error. Reconnecting and resuming the session in 486 ms`, and configuration errors name the full option path, such as `connection.startupTimeoutMs`. `SupervisorError` and `SupervisorChildError` messages describe the failure and carry a hint. An instance discovery failure keeps its transport error code and says what was wrong with the response.
    `CancelledError` accepts an optional operation, which is recorded as `details.operation` and named in the message, and its hint explains that signals the SDK passes to handlers abort when the client shuts down

    The `inputValidation.path` and `constraint` values are unchanged. Messages remain changeable text, so match on `code`, `reason`, `field` and `inputValidation` and on log record codes instead

- 7733b23: Provide a native client as an Effect service with `FluxerClient` from the Effect entry point.
  `FluxerClient.layer(options)` creates the client in the layer's scope and shuts it down when that scope closes.
  `FluxerClient.layerConfig({ token: Config.Redacted("FLUXER_BOT_TOKEN") })` reads the token, and optionally any other top-level setting, from Effect `Config`. The token stays redacted until the client receives it.
  A missing Config value fails the layer with `ConfigError`, while a blank token or another invalid setting dies with `ConfigurationError`.
  Building either layer does not connect. Register handlers, then call `client.connect()` or `client.run()`
- 7733b23: Add `FluxerTestClient` to `@neontechspace/fluxerly/effect/testing` for applications that read their client from the `FluxerClient` service.
  `FluxerTestClient.layer(options)` creates a test client with `createTestClient` and provides its client as `FluxerClient` and the whole test client, with its controls, as `FluxerTestClient`. Application code then runs against the in-memory Fluxer unchanged.
  Closing the layer's Scope shuts the client down and dies with `UnhandledTestFailuresError` for a handler failure the test did not read
- 7733b23: Read the community that owns a custom emoji or sticker with `emojis.fetchSource(id)` and `stickers.fetchSource(id)` in both entry points. Fluxer calls a community a guild.
  The result is a frozen `ExpressionSourceGuild` with the community's `id`, `name`, `icon` hash and badge `features`.
  Fluxer answers when the source community is discoverable or the bot is a member of it. A private or unavailable source community fails with `GuildOperationError` whose `apiError.code` is `unknownResource`.
  Badge names added by Fluxer later are kept rather than failing the read, and a response missing any documented field fails with reason `response`
- 7733b23: The `members.fetchCanManage` method accepts `actorUserId` to check whether another member, such as the moderator who ran a command, outranks the target instead of the bot. It reads that member in place of the bot's own membership, and an invalid ID fails with reason `input` before any request. Both entry points name the option type `CanManageOptions`
- 314ac29: Add `fileSessionStore(directory)` to both entry points, a built-in `SessionStore` for `sharding.sessions` that keeps one JSON file per shard. Saves write a temporary file with mode 0600, flush it and rename it over the shard's file, so a crash never leaves a partial snapshot. A missing file loads as no snapshot, and a corrupt file rejects without quoting its contents, so the session ID never appears in logs
- abb5d3f: Add the `guildHealthUpdate` event with a frozen `GuildHealthUpdate` payload, `{ guildId, degraded }`, in both entry points. Fluxer sends it when the server hosting a community starts or stops lagging. It does not mean that the bot is disconnected or that the community is unavailable, and the SDK neither reconnects nor clears caches because of it
- 1afd073: Add `GuildCreate.isNewJoin` to distinguish provider-reported joins from startup and recovery availability snapshots through both APIs. Existing `guildCreate` delivery and `connect()` readiness remain unchanged

    Classification requires a bot gateway that supplies Fluxer's availability marker. Legacy instances that omit it for startup snapshots cannot be classified reliably, and a join dispatch may replay during Resume

- 7733b23: Recognize Fluxer's `TWO_FACTOR_REQUIRED` rejection in both entry points. A kick, ban, timeout or other action that needs a moderation permission in a community that requires two-factor authentication now fails with `apiError.code` set to `twoFactorRequired` and `apiError.providerCode` set to `TWO_FACTOR_REQUIRED`, instead of `apiError` set to `null`. Fluxer returns it when the account that owns the bot's application has no two-factor authentication enabled and the bot does not own the community.
  Communities, which Fluxer calls guilds, gain an optional `mfaLevel` field with the new `GuildMfaLevels` constants `None` and `Elevated`, so a bot can see this requirement before it sends a moderation request. The field appears on fetched communities, community list entries and `guildCreate` and `guildUpdate` events. A community whose `mfa_level` is present but not 0 or 1 is treated as malformed, like other malformed community fields

    The moderation and message deletion references describe this requirement, and the `messages.deleteMany` reference states that it requires `ManageMessages` even for the bot's own messages

- 7733b23: Add `snowflakes.shardFor(guildId, totalShards)`, which returns the shard Fluxer routes a community's events to, and `client.shardIdForGuild(guildId)`, which returns this client's shard for a community or `undefined` when another process owns it. Fluxer calls a community a guild. Both APIs provide them

    For an invalid ID, the helper throws `HelperError` with reason `id`, and for a total outside 1 through 16,384 with the new reason `shardCount`. The client method throws `ConfigurationError` for an invalid ID

- 7733b23: Pass an `EventContext` with `shardId` and `receivedBytes` to every `client.on` handler, as the third argument in the default API and the second in the Effect API.
  The context names the local shard that received the event and the byte length of the gateway frame that carried it

    Add `client.use(middleware)` to run event middleware around every later `on` handler invocation, including those of existing subscriptions, command routers and `runBot` handlers.
    Middleware runs in registration order, receives the event name, payload, context and subscription ID, and can skip the handler by not calling `next`.
    Failures of middleware and of the handler inside it are reported like handler failures, so middleware cannot hide a handler failure.
    Both APIs return a `MiddlewareRegistration` with `close()`. The default registration also works with `using`, and the Effect API ends the registration when the executing Scope closes and runs middleware with the services available at registration

- 7733b23: Add the `partition` handler option to `client.on` and `runBot` events, in both entry points, to keep related events in order while unrelated events run side by side.
  Events with the same key run one at a time in receive order, and events with different keys run in parallel up to `concurrency`, which defaults to 8 when a partition is set.
  The value `"guild"` keys each event by its community, which the API calls a guild, and a direct message by its channel. The value `"channel"` keys each event by its channel, or by its community when it has no channel. A function receives the event and returns its own key.
  Waiting events still count toward the queue limits. A partition function that throws or returns a value other than a string or undefined is reported as a failure of that event's handler, which then does not run
- 7733b23: Add `gateway.ignoredEvents`, `gateway.flags` and `gateway.presence`, sent in each new session's Identify.
  The `ignoredEvents` option lists dispatch names Fluxer should not send, or `"auto"` to suppress every type no registered event, enabled cache category or SDK feature needs, computed at each new session. A handler registered after a session started receives suppressed types only from that shard's next new session, and a `raw` subscriber disables automatic suppression.
  Setting `flags: { debounceMessageReactions: true }` turns on Fluxer's `DEBOUNCE_MESSAGE_REACTIONS` flag, merging direct-message reaction runs into `messageReactionAddMany`.
  The `presence` option sets the initial presence, which Identify carries and the SDK publishes after READY as if `presence.set` had been called before connecting.
  An explicit `ignoredEvents` list that names a type the SDK or an enabled cache needs fails client creation with `ConfigurationError`. `GatewayOptions` is a new public type
- 7733b23: Expose the instance's advertised web domain migration as `domainMigration` on `ResolvedInstance`, typed as the new `InstanceDomainMigration`, and log an Info record when a migration is enabled
- 314ac29: Add `client.logging.configure({ level, categories })`, which changes a running client's log level and per-category levels with the same validation as the creation settings. Omitted settings return to their defaults, and the `debug` setting and `FLUXERLY_DEBUG` still apply. The Effect API has the same member, because its clients apply these levels before records reach the Effect logger and the two clients keep the same members. The new `LogLevelSettings` type describes the accepted settings
- abb5d3f: `messages.delete`, `messages.deleteMany`, `messages.pin` and `messages.unpin` accept an `auditReason` option in both entry points, which Fluxer now records in the community's audit log
- 7733b23: Message operations accept a plain string as the whole message and an `EmbedBuilder` wherever they accept embeds, in both entry points.
  A string such as `client.messages.send(channelId, "Hello")` is shorthand for `{ content: "Hello" }` in `messages.send`, `messages.reply`, `messages.edit`, `directMessages.send` and a webhook client's `send` and `editMessage`.
  An `EmbedBuilder` in `embeds` is built once when the operation reads its input, so `client.messages.reply(message, { embeds: [builders.embed().title("Status")] })` needs no `build()` call and later changes to the builder do not affect that operation
- 7733b23: Send text-to-speech messages with `tts: true` on `messages.send`, `messages.reply`, `directMessages.send` and the `runBot` reply helpers.
  A non-boolean value fails with reason `input` before any request. In a community, Fluxer sends a normal message without an error when the bot lacks the Send TTS Messages permission.
  Webhook messages do not accept `tts`, because Fluxer never sends a webhook message as text-to-speech. Webhook sends, replies and forwards with `tts` fail with reason `input` before any request.
  Messages gain an optional `tts` field, selectable through `messageFields`. Fluxer does not store the value, so it is meaningful only on the message returned by a send and on `messageCreate` events. Fetches, history pages and other later reads always report `false`. A message whose `tts` is present but not a boolean is treated as malformed, like other malformed message fields
- 7733b23: Add `MessageType` constants to both entry points, naming the values of `Message.type`, for example `message.type === MessageType.UserJoin`. The constants are `Default`, `RecipientAdd`, `RecipientRemove`, `Call`, `ChannelNameChange`, `ChannelIconChange`, `ChannelPinnedMessage`, `UserJoin`, `ChannelFollowAdd`, `ThreadCreated`, `Reply` and `ThreadStarterMessage`.
  `Message` stays one shape rather than a union by type, because Fluxer returns the same message fields for every type. A value Fluxer adds later is still kept in `Message.type`
- d3a22bc: A missing-permission rejection now names the permissions the failed operation needs, in both entry points. When Fluxer answers HTTP 403 with `MISSING_PERMISSIONS`, guild, channel, message, send and webhook operation errors list them in `details.requiredPermissions` as `Permissions` keys, such as `["ViewChannel", "ManageChannels"]`, and the hint names them, as in "The bot needs View Channel and Manage Channels for this operation". The hint also says where to grant them and adds other checks behind the same rejection, such as role hierarchy for moderation or Manage Roles when a channel edit changes permission overwrites. Fluxer does not report which permission is missing, so the bot may already have some of the listed ones.
  The change covers 72 operations, including channel, webhook, invite, role, member moderation, message, pin and reaction operations. Operations whose checks depend on data the SDK does not have, such as editing or deleting an emoji or sticker, and `rest.request` keep a general hint without `details.requiredPermissions`. Operations without an entry that previously received the generic message-sending or moderation hint now receive the general hint instead
- 7ec55f6: `PresenceUpdate`, and so each entry of `PresenceUpdateBulk` and of the presences in a member chunk, now carries `customStatus` in both entry points, instead of dropping the custom status Fluxer sends. The value is `null` when the account has none, which includes an offline or invisible account because Fluxer hides the status of one, and otherwise an `ObservedCustomStatus` with `text`, `emoji` and `expiresAt`. The `emoji` field is `null` or an `ObservedCustomStatusEmoji` with `id`, `name` and `animated`, so a custom emoji keeps its ID and animation flag and a Unicode emoji has a name and no ID and always reads as `animated: false`. Fluxer stores custom statuses without validating them, so a field of the wrong type reads as `null` and the presence is still delivered
- 7733b23: Add the `raw` event, which delivers every gateway dispatch a shard accepts as `{ shardId, t, s, d }`, including `READY`, `RESUMED` and types this SDK version does not decode. The body is Fluxer's unvalidated wire data and is not part of the SDK's compatibility contract. Delivery is logged at Trace with code `events.raw`, and nothing is built while no `raw` subscriber exists. Types listed in `gateway.ignoredEvents` never arrive

    Add `client.gateway.send(shardId, op, d)` for gateway commands without an SDK method. It fails with `GatewaySendError` whose `reason` is `input` for invalid arguments or frames above Fluxer's 4,096-byte limit, `reserved` for heartbeat, Identify, Resume and server-only opcodes, `notOwned`, `notReady` or `busy`, and with `ClientClosedError` after shutdown. A throw from a getter or `toJSON` in the command data rejects with `SdkDefect` code `application.defect`, and cycles, BigInt values and overly deep data fail with reason `input`. Completion means the frame was handed to the connection. Each sent command is logged at Debug with code `gateway.commandSent`

- 34b3ab0: Reaction pages show several pages in one message that people flip with ◀ and ▶ reactions, because Fluxer has no buttons. Call `ctx.paginate(pages)` in a prefix command, where only the command's author can flip by default, or `client.messages.paginate(channelId, pages, { users })` elsewhere, in both the default and Effect APIs. Pages are strings or `{ content, embeds }` objects. Adding or removing an arrow both count as a click, so the bot needs only Add Reactions and Read Message History, and `removeClicks: true` instead removes each click, which needs Manage Messages. Listening stops after `idleMs` (default 60,000) without a click and at most after `timeoutMs` (default 300,000), then the bot removes its own arrows and the current page stays. The result reports `idle`, `timeout` or `singlePage`, and failures and cancellation use the usual failure channel. The new `ctx.sendHelp()` sends the router's help as one message, or as reaction pages when it needs more than one page. So that pages started after connecting receive clicks, `gateway.ignoredEvents: "auto"` now always keeps `MESSAGE_REACTION_ADD` and `MESSAGE_REACTION_REMOVE`
- 7733b23: Export the types that public signatures already referenced, so they can be named in application code and appear in the reference.
  Both entry points now export `FormatHelpers`, `SnowflakeHelpers`, `DisplayHelpers`, `PermissionBitHelpers`, `ColorHelpers`, `TextHelpers`, `LinkHelpers` and `AssetHelpers` for the helper objects, whose `tryParse` methods return a Result in the default entry point and an Effect in the Effect entry point, and `Operation`, `MessageContent`, `EditMessageOptions`, `WebhookMessageOptions`, `AuditLogFilter`, `AuditLogQueryBase`, `AuditLogIterationQueryBase`, `CommandArgumentOptionalValue` and `ErrorMatchHandlers`.
  Both entry points add `Commands` and `PrefixCommandBatch`, each with its own API's shape, and the Effect entry point adds `BatchRequirements`, `CommandRequirements`, `EffectRequirements`, `BotEventServices` and `HandlerServices`

    Every public export now has a reference category, and each client method has one description shared by both entry points, with the differences between them stated separately

- 7755411: Every resource cache kind now accepts a `maxAgeMs` callback, as the `messages` cache already did, so an application can choose per community, channel or other snapshot what gets cached. The callback receives the frozen snapshot and returns a duration in milliseconds, `null` for no age limit or `0` to skip retention, for example `channels: { maxAgeMs: (channel) => (watched.has(channel.guildId) ? null : 0) }`. A callback that throws or returns an invalid value removes the older copy and is reported as a `cache` failure to the client-level `onError`, or logged at Error, without changing the event or REST result. `ResourceCacheSettings` now takes the snapshot type as a type parameter, and `ClientOptions.cache` passes the matching type for each kind
- 7733b23: Add `client.rest.request({ method, path, query?, body?, files?, auditReason?, timeoutMs? })` for Fluxer API routes without an SDK method.
  Default calls return a `ResultAsync` and accept `signal`, and Effect calls return an Effect. Both resolve with `{ status, headers, body }`, where header names are lower case and `body` is the parsed JSON body or `undefined` for an empty response.
  Requests use the client's credential, queue, learned rate-limit buckets, 429 waits, deadline, logging and bounded GET retries. Other methods are sent again only after a confirmed 429, never after an uncertain outcome.
  Paths must be relative API paths such as `/users/@me`, without a scheme, host, query, fragment, dot segments or the `/v1` prefix. Token-authenticated webhook routes are rejected because their credential is part of the path.
  Invalid input fails with `RestRequestError` reason `input` before any request, a non-2xx status fails with `RestRequestError` carrying the status and sanitized `apiError`, and a request after shutdown fails with `ClientClosedError`. Logs, metrics and spans show only a route template in which IDs, codes and other non-word segments are placeholders.
  The `files` field accepts the message attachment inputs and sends them inline as multipart form data with their metadata in `payload_json`
- 7733b23: Add the `rest` client option to tune REST scheduling: The `concurrency` setting for Fluxer API requests that run at once (1 through 64), `mediaConcurrency` for attachment downloads (1 through 64, default 4), `maxQueued` (1 through 65,536, default 256), `queuedJsonMaxBytes` (64 KiB through 256 MiB, default 4 MiB) and `defaultTimeoutMs` (default 30,000).
  By default a client runs 4 API requests at once for each of its shards, up to 64, instead of 4 in total, and the limit follows the shard plan when `sharding: "auto"` sizes or enlarges it. An explicit `concurrency` is used as given.
  The `defaultTimeoutMs` setting replaces the fixed 30,000 ms deadline of REST operations and attachment downloads that omit `timeoutMs`.
  Invalid values throw `ConfigurationError` naming the field in the default API and are defects in the Effect API, and `client.diagnostics().rest` reports the configured capacities

    A request that fails with reason `busy` because the REST queue or the upload byte budget is full now logs `rest.busy` at Warn, at most once a minute, naming the full limit. Every such failure is counted in the new `diagnostics().counters.restBusy` counter

- 7733b23: A shard that resumes a session from the `sharding.sessions` store now refills the enabled community, role and channel caches through REST, because a resumed session receives no community data. Fluxer calls a community a guild. Once every shard is ready, the SDK lists the bot's communities and fetches each one on a resumed shard, one request at a time, so application requests keep the other REST slots and rate limits apply as usual. The refill is logged with code `lifecycle.cacheRefill`, at Info when it succeeds and at Warn when some communities fail or it stops after 10 failures

    Set `sharding.refillCaches` to `false` to skip the refill

- 37612fd: The `runBot` `commands` option now accepts the delivery settings of the router's `attach` in both entry points: `concurrency`, `partition`, `overflow`, `maxPendingMessages` and `maxPendingBytes`. They reach the router unchanged and are checked before any client exists, so an invalid value throws `ConfigurationError` in the default API and dies with it in the Effect API. Previously `runBot` passed only `onError`, so its commands always ran eight at a time and dropped the oldest waiting message when 256 were waiting. A command router set to `overflow: "stop"` stops the bot when its queue fills, like a handler. The commands guide shows the settings
- dd52acd: The default API's `runBot` passes its `setup` callback a second argument, `{ signal }`. The `AbortSignal` aborts when the bot begins stopping for any reason, including a requested stop before its drain, a failure and a stop while setup is still running. Pass it to SDK operations, or clear timers and end other background work started in `setup` when it aborts, so that work ends with the bot. The runner does not track or await such work.
  In the default `createTestBot`, the signal aborts when the test bot's shutdown starts

    The Effect API's `setup` is unchanged. It already runs in the bot's Scope, so its finalizers run and fibers it forks into that Scope are interrupted when the bot stops

- 7733b23: Add scaling options for large bots.
  The setting `sharding: "auto"`, or `totalShards: "auto"`, counts the bot's communities at the first connect and uses one shard per 2,000 communities. Fluxer calls a community a guild. Fluxer rejects a new session with close code 4011 (sharding required) when one shard holds more than 2,500 communities, and community IDs do not split evenly across shards, so the lower target keeps every shard below that ceiling and leaves room to grow. Counting the communities has its own `connection.startupTimeoutMs` deadline, so a slow count does not shorten the time the shards get to connect. Until the count completes, `client.shards` is empty. Automatic sizing assigns every shard to the client, so processes that split the shards need an explicit total.
  When the bot outgrows its plan while the client runs and Fluxer closes a shard with close code 4011, the client keeps running. The SDK counts the communities again and moves every shard to the plan for the new count, or to one more shard when the count still fits the old total. Every shard then starts a new session under the new total, so events sent during the move are missed, and the community caches refill from the new sessions. The move is logged once at Warn with code `lifecycle.resharded` and the old and new totals. After 3 moves within an hour, or at 16,384 shards, a further 4011 closure ends the client with a `ConnectionError`, and the `lifecycle.connectionEnded` record says why. An explicit `totalShards` still ends the client on the first 4011 closure.
  An application can pass `sharding.identify.permit(shardId, totalShards, signal)` to coordinate new-session Identify commands across processes, and a refused permit is logged at Error and retried like a connection failure. The coordinator owns Identify pacing, so the SDK adds no spacing of its own before a permit. A coordinator should space its permits, for example by one second, to stay within Fluxer's budget of 300 Identify commands per source IP address in each 60-second window.
  A `sharding.sessions` store loads a saved `{ sessionId, sequence, resumeUrl, savedAt, totalShards }` snapshot at startup and saves one at shutdown, so a restart within Fluxer's 60-second window resumes instead of starting a new session. Stale, malformed or foreign snapshots, snapshots saved under a different shard total and store failures are logged and never fail startup.
  The `connection.recovery` option sets `minDelayMs`, `maxDelayMs`, `attemptTimeoutMs` and `healthyResetMs` for established-session recovery, with the previous 1,000, 30,000, 30,000 and 60,000 ms as defaults, and the Effect API also accepts a `schedule` that decides recovery delays and ends recovery when it completes.
  `ConnectionRecoveryOptions`, `IdentifyCoordinator`, `SessionStore` and `SessionSnapshot` are new public types
- ce65b67: Events that shutdown or a closed subscription discards are now logged instead of disappearing without a trace. When the client closes, each subscription that still had waiting events logs one `events.discarded` Info record with the count in `fields.discarded`. Closing a subscription with waiting events logs the same record at Debug. A draining shutdown that received events for open subscriptions or collectors logs one `events.refused` Info record with the count in `fields.refused`. All of these events are also counted in the new `diagnostics().counters.eventsDropped.closed` counter. A subscription stopped by `overflow: "stop"` keeps its existing `events.overflow` record
- ada1d09: Add an optional `runBot` runner to both SDK entry points for critical subscriptions, graceful shutdown and opt-in process signal handling

    Configure event handlers in one object, with automatic subscription registration, access to the full client and a message reply helper. Keep the low-level APIs for custom lifetime and subscription control

    Keep native Effect context and Cause information while the default API returns expected failures as ResultAsync and rejects with `SdkDefect` for defects

- 7733b23: The `token` option of `supervisor.child.run` accepts `string | undefined` in both entry points, as `createClient` and `runBot` do, so `process.env.FLUXER_BOT_TOKEN` can be passed directly. A missing or blank token still fails `child.run` with `ConfigurationError` once the assignment arrives, and the parent then sees that child fail during configuration
- 7733b23: Add scaling options to the supervisor in both APIs.
  As an alternative to hand-written `assignments`, the new `processes` and `shardsPerProcess` options split every shard into contiguous blocks, one per child, named `process-0`, `process-1` and so on. With `totalShards: "auto"` the supervisor counts the communities the bot is in, which the API calls guilds, when it starts and uses one shard per 2,000 communities, as a client with `sharding: "auto"` does. The count needs the new `token` supervisor option and accepts `instance` and `transport` for a self-hosted instance or a proxy. It logs `supervisor.automaticSharding`, and a failed count fails `start` with the new `SupervisorError` reason `shardCount`, whose cause is the count's error. When Fluxer later closes a child's shard with close code 4011 because the bot outgrew the plan, the supervisor stops every child, counts again and starts children for a larger plan, logging a `supervisor.resharded` Warn. After 3 such moves within an hour, or at 16,384 shards, it fails with reason `closed` instead.
  The `identify.coordinator` supervisor option accepts the same `IdentifyCoordinator` a client accepts in `sharding.identify`, so supervisors on several hosts can share Fluxer's Identify budget. The parent asks it before every grant and adds no spacing of its own, and a refused permit is logged at Error with code `supervisor.identifyPermitFailed` while the child retries like after a network failure.
  Supervised children can keep resumable sessions across a deploy with `clientOptions.sharding.sessions` in `supervisor.child.run`. A shard plan or identify coordinator in that `sharding` object is rejected with `ConfigurationError`, because the parent assigns shards and paces Identify.
  Each child now sends its client diagnostics (gateway latency, shard states, REST queue, cache use and counters) to the parent when it finishes configuration and then every `diagnosticsIntervalMs`, 5,000 ms by default. The `status()` method shows the latest snapshot in the new `diagnostics` field of each child.
  `SupervisorChildDiagnostics` and `SupervisorChildSharding` are new public types. `ConfigurationError` can name the new fields `processes`, `shardsPerProcess` and `diagnosticsIntervalMs`, and code that switches over every `SupervisorError` reason needs a case for `shardCount`
- 314ac29: Add `say(content, options?)` to the test bot of both testing entry points. It delivers a message from a human user, waits until the bot settles as `idle` does, and returns the messages the bot sent in response in wire shape, or an empty list when it sent nothing. The default `createTestBot` now returns the new `TestBot` type, and the new `TestSayOptions` type adds message overrides to the wait options
- 7733b23: Add `@neontechspace/fluxerly/testing` and `@neontechspace/fluxerly/effect/testing` for application tests that need no network, token or Fluxer account.
  The `createTestClient` function returns a real client wired through the `transport` option to an in-memory Fluxer, together with controls: The `ready()` control connects through a protocol-v1 fake gateway, `emit(type, payload, { shardId })` delivers a wire dispatch such as `MESSAGE_CREATE` through the SDK's own decoders, caches and handlers, and `disconnect({ shardId, code })` closes a shard's connection so the client resumes, or stops for a fatal close code.
  The `user` and `heartbeatIntervalMs` settings choose the bot account reported in READY and the HELLO heartbeat interval.
  The `rest.respond(matcher, response | handler)` control answers HTTP requests matched by a `"METHOD /path/:param"` pattern, a RegExp or a `{ method, path }` object, `requests()` and `commands()` record what the client sent without its token or Authorization header, `logs()` captures log records at the configured level while still calling application sinks, and `counters()` reads the diagnostics counters.
  Message sends and edits without a matching `rest.respond` registration receive an echoed bot message. Other unmatched requests receive a Fluxer-shaped 404 and a `testing.unmatchedRequest` Warn record. Register an explicit failure response to test a rejected message send or edit.
  The native `createTestClient` is scoped: Closing its Scope shuts the client down and closes the transport, while the default client uses `shutdown()` or `await using`.
  Both entry points share `fixtures`, `createFixtures` and `fixtureToken`: Deterministic snake_case wire builders for users, the bot user, communities, GUILD_CREATE bodies, channels, roles, members and messages whose defaults refer to one community, channel and author

    The `createTestBot` function tests a bot written for `runBot` as written. It takes the bot's own options object, registers its `events` and `commands` with the same handler contexts, delivery defaults and command router as `runBot`, and runs `setup` once in `ready` before connecting. The `signal`, `processSignals`, `reportFailure` and `drainMs` settings are accepted and ignored, and an undefined `token` uses the fixture token.
    A misspelled or unsupported option key throws `ConfigurationError` with a hint naming the closest key that `createTestClient` or `createTestBot` accepts, as `createClient` does. A failed setup rejects `ready` with `ApplicationError`. The result is the usual test client, typed `TestBot` in the Effect entry point

    Tests wait without building their own promises or sleeping.
    The `TestRoute.next()` control returns the next request a registered response answered, in order, including one that arrived before the call.
    The `idle()` control waits until no handler or command is running and no request is pending, which confirms that the bot did nothing after an emitted event.
    Both fail with `TestTimeoutError` after `timeoutMs` when it is passed and otherwise wait without a deadline, and the native entry point returns them as Effects.
    Their timers stay real when a test fakes timers, for example with `vi.useFakeTimers()`. The SDK runs on `setImmediate`, so fake timers must leave it real, and `idle()` rejects with `ConfigurationError`, or dies with it in the native entry point, instead of settling while no handler can run

    A test client fails the test when application code failed without a handler, such as an event handler or command that threw, or returned a failed Result such as a rejected reply, while no `onError` hook was registered.
    The default `shutdown()` and `await using` disposal reject with `UnhandledTestFailuresError`, which lists the Error records of those failures.
    The native `shutdown()` fails with it, and closing the scope that created the test client dies with it.
    Each failure is reported once, so a later shutdown succeeds.
    A test that makes application code fail on purpose reads the failure from the `failures()` control, which marks it as expected, or handles it with `onError`

- 7733b23: Add the advanced `transport` client option. Its `fetch` and `webSocket` settings replace the HTTP and WebSocket implementations, for example for proxies, instrumentation or tests, and `userAgent` replaces the User-Agent header.
  Replacements receive every client request, including instance discovery, REST, signed upload parts, attachment downloads and gateway connections. Invalid values throw `ConfigurationError` naming the field in the default API and are defects in the Effect API.
  Bot, webhook and OAuth clients now send `User-Agent: Fluxerly.js/<version> (+https://fluxerly.neontechspace.com)` with every HTTP request and gateway handshake. A configured `transport.userAgent` replaces it for a bot client.
  Custom WebSocket factories receive the handshake headers, including the User-Agent, in `WebSocketOptions.headers`
- 1eeb268: A client created without `sharding` settings now keeps running when the bot outgrows one shard. Fluxer refuses a new session with close code 4011 (sharding required) once one shard would hold more than 2,500 communities, and such a client previously ended with a `ConnectionError`, so a restart or a lost session took the bot down until its configuration changed. The client now counts the bot's communities and moves to a larger plan as `sharding: "auto"` does, with the same limit of 3 moves within an hour, and logs `lifecycle.resharded` at Warn with the old and new totals. Every shard starts a new session for the move, so events sent during it are missed. While the bot stays above the limit, each start first opens a session that Fluxer refuses, which `sharding: "auto"` avoids. An explicit `totalShards`, including 1, still ends the client on 4011, and supervised children are unchanged because the supervisor always assigns an explicit plan
- dd52acd: Add `client.users.getSelf()` to both entry points, a local lookup of the bot's own public account as the gateway's READY reported it, without a request. It returns the `User` directly in the default API and a never-failing Effect in the Effect API, like `users.get`.
  The result is undefined until the client's first READY, and also while no READY has carried a complete account. A later READY replaces it only when it carries a complete account, and the value remains available after the client stops. Other user updates do not change it, so use `users.fetchSelf` for a current remote snapshot
- 2b86017: `MessageFlags` gains `VoiceMessage` (8192), which marks a voice message in Fluxer. Message and webhook send and edit operations still reject this bit before dispatch, because only `SuppressEmbeds` and `SuppressNotifications` are writable in this SDK
- a4c3572: `VoiceState`, which `voiceStateUpdate` and `voiceStateSnapshot` deliver, now reports `isSelfVideoOn`, `isSelfStreaming`, `viewerStreamKeys` and `member`. The first three also appear on `CallVoiceState`, while `member` does not, because Fluxer attaches no community member in a private call. The `member` field is the same `GuildMember` shape that member events use and is omitted when Fluxer sends none. An omitted video or stream flag reads as false and omitted watched streams read as an empty list, so events from servers that do not send them still arrive. A voice state whose member data is present but malformed is rejected whole, like any other malformed field
- abb5d3f: Webhook message sends, replies and forwards accept an optional `nonce` in both entry points. For five minutes, Fluxer then tries to suppress another send from the same webhook with the same nonce, which helps after a lost response but does not guarantee exactly-once delivery. Webhook sends without a nonce send none, and a forward that sets a nonce both on the message and on its source fails before the request

### Patch Changes

- 86695d5: The shipped agent guide in `agents/AGENTS.md` now maps common bot tasks, such as sending messages, moderating members, checking permissions and testing, to the declaration file and members that cover them, instead of pointing agents at the re-export file `dist/index.d.ts`. It sends agents who need the website to its task index and method-by-task list first, and explains how to tell whether those pages match the installed version. The section `fluxerly agents` writes names the installed package's manifest as the place to compare versions and mentions the task map
- d67c5b3: API comments now state several limits precisely. By default a client runs four REST or upload requests per local shard, up to 64, and four attachment downloads, and the `rest.concurrency` and `rest.mediaConcurrency` options change these numbers. Effect API users, direct messages, webhooks and application calls use the client's `rest.defaultTimeoutMs`, not a fixed 30 seconds. The `users.fetchSelf` and `directMessages.open` comments explain when a result is not cached, and the `users.fetch` and `directMessages.fetch` comments state the 256-ID exception
- 5e98527: A native `on`, `messages.collect` or `messages.collectReactions` registered in an already closed scope closes at once again. With Effect 4.0.6 or newer, the subscription or collector stayed open and client shutdown waited for it forever
- a89dc6d: Contain accidentally returned Promise and thenable rejections in the default API's Effect logger adapter and in structured logging callbacks, without changing SDK operation outcomes or adding asynchronous delivery or flushing guarantees
- 38d41bf: The `messages.deleteOwnMessages` comments now describe Fluxer's wider deletion. Called with a channel ID, it also deletes the bot's messages in every thread under that channel, active or archived, and for a forum or media channel it deletes the bot's messages in its posts. Called with a thread ID, it still clears only that thread
- 8b70a5c: The missing-permission hint for `messages.addReaction` now says that only a new reaction with a custom emoji from another community needs Use external emoji, matching Fluxer, which no longer checks that permission for the community's own emoji
- c44e7bc: Member avatar and banner inputs and group direct message icons now accept an image data URI with parameters such as `;charset=utf-8`, as community icons already did. Before, the SDK rejected them locally although Fluxer accepts them
- 0f8a442: The `.env` file that `fluxerly init` creates for the bot token is now readable only by its owner on Linux and macOS, with mode 0600, so other local accounts cannot read the token. An existing `.env` keeps its content and permissions
- 408fafb: Request text with a lone surrogate, half of a character such as an emoji left by `slice`, now fails locally with reason `input` and a message that explains the fix. Before, Fluxer answered it with an HTTP 503 error page and stored nothing, which looked like an outage. This covers every request the SDK encodes, such as message content, embeds and channel topics. The `text.truncate` and `text.split` helpers and `toWellFormed()` clean such text, and `client.rest.request` still sends its body as given
- 051a969: The `members.move` comments now explain a refusal Fluxer added. Moving a member into an occupied voice channel whose participants all use peer-to-peer voice leaves the member in its current channel and fails with reason `rejected`, HTTP 400 and `details.providerCode` `USER_NOT_IN_VOICE`, even though the member is in voice. A retry fails the same way while the destination stays in peer-to-peer mode
- e831234: The Effect API `supervisor.child.run` helper now succeeds when the parent stops the child before its gateway session is ready, as the default API helper already did. It previously failed with `ClientClosedError` after that normal stop
- a89dc6d: Releases now come in two kinds, Nightly and Stable, and the README's install advice says so. Every Stable ships the same code as a published nightly.
- 8e2a652: A nightly is an automatic build of the latest source, published under the `nightly` npm tag twice a day when the SDK changed, with a version such as `1000.0.0-nightly.20261019.57`, which carries the UTC build date and the run number. Run numbers only grow but can skip values, while the core of a nightly version can drop when a pending major or minor note is removed. A nightly can include breaking changes, so install it with `--save-exact`, or `--exact` with Bun.
- 08747b6: The `rest.rejected` Warn record logged for a refused permission overwrite write now carries a precise `fields.hint`. Before, a 403 `MISSING_PERMISSIONS` on setting or removing a channel's permission overwrite logged the general missing-permission hint. Now the hint is the one that `channels.setPermissionOverwrite` and `channels.removePermissionOverwrite` already put on their errors: It names Manage roles, where the channel's permission overrides title it "Manage permissions", the rule that the bot can allow, or stop denying, only permissions it has in the channel (for a removal, that it needs every permission the overwrite denies), and the `permissionBits.refusedGrants` helper. No code change is needed
- e5e7d10: Fixes for the guild cache, command replies, retry classification and message cleanup. A successful `discovery.apply`, `discovery.edit` or `guilds.editVanityUrl` call no longer stores its reply as a cached guild, so `guilds.get` and guild enumeration no longer return an application or vanity object after one of these writes. These writes now only remove the cached guild

    The `MessageCleanupError` from a `preview` whose `filter` threw now keeps the thrown value as `cause`, as documented

    With `mentionPrefix`, help pages and the usage line of a rejection reply now put one space between the bot mention and the command name, such as `<@99> say <text...>` instead of `<@99>say <text...>`. A cooldown reply now gives a wait over 60 seconds in minutes, hours or days, with at most two units rounded up, such as "Try again in 1 hour 1 minute" or "Try again in 1 day 1 hour", instead of a count of seconds

    The `errors.isRetryable` function now returns `false` for a `ConnectionError` with reason `network` and an HTTP 4xx status, such as a discovery 404, matching the SDK's own retries. A network failure without a status or with a 5xx status stays retryable

    The default API `client.observeState` now throws `ConfigurationError` for a listener that is not a function, instead of logging an observer failure on every state change

    The `CommandArgumentMetadata` comments no longer give `user`, which registration rejects, as a type example, and say that a custom argument can also use `rest`

- e5e7d10: A session saved by `sharding.sessions` is now resumed at most once. Before, a restart that resumed a saved session and then crashed left the old snapshot in the store, so a restart within 60 seconds of the original shutdown could resume it again and receive the same dispatches a second time, including any dispatch that caused the crash. Before resuming, startup now saves a copy of the loaded snapshot with an empty `sessionId`. A later load of that copy starts a new session and logs `lifecycle.sessionSnapshotIgnored` at Warn, until the next shutdown saves a resumable session again. Custom stores receive this extra `save` call at startup. If it fails, the shard logs `lifecycle.sessionSaveFailed` and starts a new session instead of resuming

    Durations in log messages no longer read "1 min 60 s" or "60.0 s" near a minute boundary, or "1000 ms" just below a second. They now read "2 min 0 s", "1 min 0 s" and "1.0 s"

    A command reply for a rejected `duration` argument now shows its bounds in the argument's own syntax, such as "from 1s to 1h30m", instead of in milliseconds such as "from 1000 ms to 5400000 ms"

- 3dc3081: An explicit `client.shutdown()` of a connected client now logs a failed cleanup step, such as a socket close that throws or an event handler or collector callback whose cancellation cleanup fails, at Error in the lifecycle category and counts it in `diagnostics().counters.cleanupFailures`. Its final record previously said the shutdown completed and the counter stayed at 0
- 3dc3081: When `client.shutdown()` cancels a running message or reaction collector callback whose cleanup fails, that failure now reaches the shutdown outcome, as an event handler's cleanup failure already did. It previously appeared only in the collector's own result
- a89dc6d: The package's documentation links, the agent guide and the `init` command's guide link now point to the website at `https://fluxerly.neontechspace.com`.
- 963f0be: The comments on `GuildBan.moderatorId` and `AuditLogEntry.userId` now state that the ID `"0"` is the Fluxer system user. Fluxer records a member removal, ban or ban removal made by its staff under that ID, and a staff ban stores it as the moderator. An invite pause that Fluxer places, lifts or lets expire is also recorded under `"0"` as a `GuildUpdate` entry. Both IDs already decoded, so no behavior changes
- e5e7d10: With the default `childOutput` of `prefix`, a supervisor now reads each child record and prints it in the format of the stream it goes to. SDK records print as readable labeled lines on a pretty stream, and as JSON Lines with a `fields.child` entry on a `json` stream. For this, default-API children always log `json`, as do Effect API children whose `logging.format` is `json`. Setting `FLUXERLY_LOG_FORMAT` or `FLUXERLY_LOG_COLOR` in the child environment still takes precedence

    Before, starting a bot with a terminal on standard output and standard error redirected, such as `node supervisor.js 2> errors.log`, gave children readable colored lines. Their Warn and Error records then reached the parent's JSON standard error as `supervisor.childOutput` text, without their level, code and fields, and without the documented `fields.child` entry. Those records now keep their shape and gain `fields.child`, while standard output still shows readable lines

- e831234: The supervisor no longer fails with a `SupervisorError` of reason `spawn` when it stops a child while the supervisor keeps running, such as for a reshard or an unconfirmed Identify permission, and a message to that child fails because the child is exiting on its own at that moment. The supervisor waits for that exit, or force-terminates the child at the `shutdownTimeoutMs` deadline, and then handles the exit as usual, in both APIs
- 1d54b09: The supervisor `waitForClose` method now returns success after a normal shutdown even when a child's stop request fails because the child is exiting on its own at that moment. It previously returned a `SupervisorError` of reason `spawn`. The shutdown completes once the child exits, or at the `shutdownTimeoutMs` deadline for a child that is still running, in both APIs
- 99bf06d: The test kit now normalizes message content as Fluxer does. Fluxer removes form feed (U+000C) and U+202E from sent message text and trims surrounding whitespace before it stores and delivers the message, so a user who types `!ping ` reaches the bot as `!ping`. Before, `say` delivered the content unchanged, so a test could ignore input that a live bot answers, or the other way round. Now `say` delivers the normalized content, and the automatic reply to an unregistered message send or edit echoes the normalized content too. A test that expected a bot to ignore content with surrounding whitespace through `say` now sees the bot answer it, as it would on Fluxer. Delivering `fixtures.message` through `emit` still passes content unchanged
- f1aebe9: The coding agent guide's list of APIs that Fluxerly does not have, such as `client.login` and message methods, now stands on its own without naming another library. Its rules section, which `fluxerly agents` copies into an application's `AGENTS.md`, keeps the instruction to use only declared methods. Run the command again to refresh an existing section
- 6655b27: The `AGENTS.md` section that `fluxerly agents` writes now records `npx --no fluxerly agents` or `bunx --no-install fluxerly agents` as its refresh command, and pnpm projects keep `pnpm exec fluxerly agents`. These forms never install a package automatically, because the unscoped `fluxerly` name on npm is not this SDK, so the SDK must already be installed in the project. Run the command again to update an existing section
- abb5d3f: API comments now explain recent Fluxer behavior. Member search can fail with `twoFactorRequired` in a community that requires two-factor authentication for moderators, even without filters. The older `nsfw: false` channel field restores inheritance on create and edit, and `nsfwOverride: false` marks a channel as not adult-only. Message search in an age-restricted community can include adult content even when `includeNsfw` is false. Member queries over the gateway match the start of a nickname, global name or username. A rejected bot token or OAuth grant can come from the owning account's standing, which a new token does not fix
- 7733b23: TypeScript now reports a mistake in one argument descriptor of `registerMany` or the keyed `commands` object of `runBot`, such as `{ type: "int" }`, on that descriptor with the list of valid types, and the other commands keep their inferred `values`. Previously the error named the whole schema and every command lost its value types
- 1afd073: Reject malformed array entries using their indexed values while preserving documented local bounds

    Reject impossible calendar dates in embed timestamps, pin cursors, guild history cutoffs and status expiry before dispatch or retention. Apply the same calendar validation to received message, pin, channel, guild, member, invite, ban and discovery timestamps

- 1afd073: Expose Fluxer's recorded positive member-ban message-deletion duration through audit-log REST reads and gateway events
- 1afd073: Honor inherited and non-enumerable audit-log iterator bounds, preserving requested cursors and enforcing page limits through both APIs
- 1afd073: Keep malformed nested allowed-mention selections and embed values other than the converted color and timestamp intact when building message inputs, so message-operation validation rejects them before a request starts
- 1afd073: Preserve inherited and non-enumerable supported structural properties when builders snapshot embeds, attachments, message references and allowed mentions. Builders retain unknown own enumerable fields for message-operation validation and attachment source references
- f0e7941: The `CacheChange` example now tracks cached keys, so replaced entries and cleared kinds stay accurate. The `ResourceCacheSettings` description now names the one preload, the refill after a shard resumes a stored session, which `sharding.refillCaches` controls
- 7733b23: Expire entries in every cache category through an expiry heap and reschedule the expiry timer only when the next deadline changes, so timed cache writes no longer scan every retained entry
- 7733b23: A caller AbortSignal whose `addEventListener` throws no longer leaves the `runBot` SIGINT and SIGTERM listeners installed. The `runBot` function now registers the caller signal listener before its process signal listeners and removes it after them
- 139f4dc: Include standalone JavaScript, TypeScript and native Effect bot starters using the public SDK runner for critical subscriptions and awaited cleanup

    Clarify ordinary handler Promise ownership and add checked-JavaScript consumer coverage and symptom-based troubleshooting using existing diagnostics

- 1afd073: Accept voice-channel bitrate requests through 384,000 bits per second and return the value applied by Fluxer
- 5f6b6dd: Refresh the package README with matching JavaScript, TypeScript and Effect starter setup, explicit lifecycle ownership and installed Effect version guidance
- d19d3c7: Prefix commands now run only for messages a person typed, meaning the `Default` and `Reply` message types, and skip every other type. When a thread is created, Fluxer posts a notice of type 18 into the parent channel, with the thread's name as its content and the thread's creator as its author, so a thread named `!ping` ran the `!ping` command as its creator. The message `type` is now part of `MessageCore`, so every client keeps it, even with a `messageFields` selection that leaves it out. A message without a `type`, such as a hand-built test message, still counts as typed
- ce65b67: Reading the bot's community list page by page no longer repeats one page when Fluxer returns a page that does not move past the previous one. Automatic sharding now fails at once with a discovery `ConnectionError` that says so, and the supervisor's count for `totalShards: "auto"` reports that error as the cause of its `shardCount` failure. The count previously requested the same full page again until `connection.startupTimeoutMs` passed and then failed with a `ConnectionTimeoutError`. The cache refill after restored sessions now stops at such a page and logs `lifecycle.cacheRefill` at Warn, where it previously requested the same page until the client closed without logging the refill
- ce65b67: Log deduplication now keeps records about different shards or subscriptions apart. The same malformed dispatch on two shards previously collapsed into one record within the dedupe window, so the second shard's fault appeared only as a repeat count with the first shard's ID
- 2b9efdf: Cancelling a connect while a failed discovery response is being cleaned up again keeps the discovery `ConnectionError` alongside the interruption and the cleanup defect. The native Cause holds all three, and the default API's `SdkDefect` lists them as reasons. With Effect 4.0.1, the discovery failure had been dropped
- 7733b23: The `display.name` helper accepts a message author directly. Its user parameter now allows an absent `displayName`, as on received message authors, and falls back to the username
- 3c685e3: The deploying guide and the agent guide now say which `runBot` handles SIGINT and SIGTERM by default. The default API does unless `processSignals` is `false`, while the native Effect `runBot` handles them only with `processSignals: true`, because an Effect launcher such as `NodeRuntime.runMain` already interrupts the program on both signals and an interrupted program skips the drain. Runtime behavior is unchanged
- 37612fd: The comment on the Effect API's `BotOptions` no longer calls a missing or blank token misuse that dies with `ConfigurationError`. As `runBot` already behaved and documented, the bot fails with a typed `ConfigurationError` once the other options are valid
- 7733b23: Start faster by importing each Effect module the SDK uses from its own `effect/<Module>` subpath instead of the `effect` package index, which loads every Effect module.
  Importing `@neontechspace/fluxerly` now loads 87 Effect modules instead of 203, and `@neontechspace/fluxerly/effect` loads 133
- abb5d3f: Embed media can reference any image or video attachment through `attachment://`, following Fluxer's file-type detection, instead of only PNG, JPEG, WebP and GIF files, in both entry points
- 7733b23: Loading the package with `require()` now fails with an error explaining that the SDK is ESM-only and how to switch the project to `import`
- 1afd073: Identify affected generic event subscriptions in safe fallback diagnostics
- c3bbcf9: Cache kinds with a `maxAgeMs` expiry now release a replaced or removed snapshot as soon as the cache drops it. Previously the expiry schedule kept such snapshots in memory until their original deadline came up or enough replacements accumulated to rebuild the schedule, so frequently updated entries of every cache kind, from `messages` to `emojis` and `stickers`, could hold more memory than the cache limits suggested
- abb5d3f: A successful emoji or sticker metadata or source lookup no longer pauses unrelated requests such as message sends. Fluxer limits these lookups in one bucket per bot across all emojis or stickers, and the SDK now tracks them that way, so running out of that bucket still delays the next lookup of any emoji or sticker
- 7733b23: Pace presence, member-subscription, member-chunk, count and `gateway.send` commands on each gateway connection to at most 500 in any 60-second window, sent in order, so they stay within Fluxer's budget of 600 payloads per connection instead of closing it with 4008. Heartbeats, Identify and Resume are never delayed behind them
- abb5d3f: Gateway member requests, presence member selection and member count requests now reject IDs above 9223372036854775807 before sending, in both entry points. Fluxer ignores such IDs, so a request could wait until its timeout, and an explicit member list made only of such IDs could turn into a request for all members
- abb5d3f: When the SDK plans to resume a gateway session, it now closes the connection with code 4000 instead of 1000, in both entry points. Fluxer ends a session when the client closes with 1000 or 1001, so a reconnect after a missed heartbeat or a restart from a `SessionStore` had to identify again and lost the events sent in between. A final shutdown without a `SessionStore` still closes with 1000
- 7733b23: Event handlers use much less CPU while a backlog waits for a free handler slot
- 3c685e3: The `fluxerly init` command no longer refuses a folder that already has a `.gitignore`, such as the one the Create a bot guide has readers write before the quick start. It keeps that file and appends `node_modules` and `.env` only when a line is missing, leaving the rest and its line endings as they were, and a failed run still leaves the file untouched. Its next steps now link the guide that explains how to get the token and invite the bot to a community, and the quick start presents `init` before saving the token by hand.
- 3c685e3: The TypeScript and Effect starters from `fluxerly init` now typecheck. Node.js runs a `.ts` file by removing its types without checking them, so a type error in a generated project went unnoticed. Init now installs TypeScript 7, the version the SDK documents as required, together with the Node.js types, adds a `check` script that runs the compiler and prints the command to run it in its next steps, such as `npm run check`, `pnpm run check` or `bun run check`. The JavaScript starter is unchanged
- 3a6b15b: Initial release of Fluxerly.js
- 06be6c0: The hosted `links.installation` URL now starts at Fluxer's API authorization route, `https://api.fluxer.app/v1/oauth2/authorize`, which redirects to the hosted installation page. The previous `https://fluxer.app/oauth2/authorize` URL showed a page-not-found error. Installation links for a discovered instance still open that instance's web app directly
- 9df8363: Update the WebSocket gateway transport dependency from ws 8.21.3 to 8.22.0
- 25125b0: Log records, unsafe payload records and `describeError` output now hide the user information of a URL, such as `user:password` in `https://user:password@host/path`, in both APIs. A user name without a password is hidden too, because it can be a credential on its own. The scheme, host and path stay readable, and an `@` in a path, query or fragment is left as it was
- c927087: A `members.iterateChunks` request that would be the client's 13th member request in 11 seconds now fails at once with `MemberChunkError` reason `rateLimit` and a `retryAfterMs` wait, without being sent. Fluxer accepts 12 member requests per account in 10 seconds and drops the rest without an answer, so such a request previously waited out its whole timeout and failed with reason `timeout`. The count covers one client, or the children of one supervisor together, and other processes with the same token are not counted. Member requests sent with `gateway.send` count toward the same window from the moment the socket takes them, but are never refused
- abb5d3f: With the users or direct-message cache enabled, a member update now removes that member's cached user and clears cached direct-message channels before handlers run, in both entry points. Fluxer reports username and other account changes to bots through member updates, so cached users and DM recipients could show the old identity. Automatic gateway event selection keeps member updates for these caches even without a `guildMemberUpdate` handler. Later reads fetch fresh snapshots, and snapshots already returned stay unchanged
- 7733b23: Keep a sent message in the message cache when its gateway echo arrives before the HTTP response.
  Fluxer omits the community ID, `guild_id`, from message HTTP responses, and the cache previously treated that difference as a conflict and dropped the message.
  Other differences between overlapping observations still remove the cached message
- 7733b23: Read each message input field once when sending, replying, editing, forwarding, sending direct messages or executing webhooks, so the validated value is the one sent.
  A getter on `content`, `flags`, `embeds`, `stickerIds`, `messageReference`, an `allowedMentions` switch or an attachment field can no longer pass validation with one value and send another.
  Other operations read caller arrays and options once too. The `messages.deleteMany`, `guilds.fetchCounts`, `channels.fetchMemberCounts` and `presence.setMembers` methods copy their IDs once and use the validated copy.
  Cache entry limits, event wait options, presence input, pagination, search, member chunk, message cleanup, permission, instance resolution and attachment download options, webhook client options, supervisor options and client cache and upload settings read each field once
- 1afd073: Remove unsupported message-search cursor inputs and result cursors. Traverse numbered pages with a fixed page size, report the provider's page ceiling explicitly and reject results with missing or unrelated channel context
- 1afd073: Reject array-valued OAuth operation options before discovery or request dispatch
- 7733b23: Keep the original OAuth response cleanup failure when reader cancellation or release fails, as REST and discovery cleanup already do. The native Cause holds it as the defect, the default API's `SdkDefect` holds it as its cause, and several failures arrive as one `AggregateError`. Response bodies never become part of it
- 1afd073: Preserve unexpected OAuth construction failures as defects attributed to oauth.create, with configuration details kept private
- 1afd073: Keep OAuth consent, code exchange and revocation requests aligned with the values that passed local validation
- ae161e3: A page read whose items arrive out of ID order now fails with `details.responseField` set to `order`, as message history already did. This covers `members.fetchPage`, `guilds.fetchPage`, `messages.fetchReactionUsers` and `auditLogs.fetchPage`. Previously the error named the last field read from a valid item, such as `1.deaf`, which pointed at the wrong cause
- 6563bf3: API comments now warn where Fluxer applies one operation as several separate writes. A failed `roles.delete` can leave the role in place after some members already lost it, and a failed `channels.delete` can leave a channel that already lost its invites, webhooks, attachments and messages. A failed overwrite change on a category, through `channels.edit`, `channels.setPermissionOverwrite` or `channels.removePermissionOverwrite`, can leave some of its channels with the old overwrites, and a retry may not reach them. The `channels.reorder` comment now says its error does not list the moves that finished, and the communities guide shows how to keep the failure while reading the actual order and parents. The announcement guide's publish helpers log the sent message's ID when publishing fails, and the guide notes that a failed publish can still leave the message published
- 1afd073: Reject role and channel permission writes above Fluxer's signed 64-bit maximum while preserving unsigned 64-bit response values
- 1afd073: Prevent stale private-conversation snapshots from surviving overlapping direct-message mutations
- ce65b67: A REST request that would wait behind a known rate-limit pause past its deadline now fails at once with reason `rateLimit` and the remaining wait in `retryAfterMs`, and logs `ratelimit.deadline`, at Warn for the first such request on a route each minute when the wait is a second or longer, and at Debug for every other such request. Previously it waited until its timeout and failed with reason `timeout`, so a long global 429 held every later request on the client for its whole deadline without saying why. The pause itself still lasts as long as Fluxer asked and ends on time, so requests sent after it go out normally
- 1afd073: Accept static and animated custom-emoji markup in reaction requests and collectors. Parsed custom emoji, guild emoji snapshots and received reaction emoji now share the same input normalization across both APIs, including Unicode event values. Custom collectors continue matching by emoji ID after a rename
- 7733b23: Return the received failure at once when a GET retry after a network error or HTTP 500, 502, 503 or 504 could not start before the operation deadline, such as a long `Retry-After`. Such a read previously waited for the whole deadline and failed with reason `timeout`
- 1afd073: Validate bounded resource input arrays from one indexed snapshot before encoding or dispatching requests
- ce65b67: A connection lost while a REST response body arrives now fails with reason `network`, keeping the sanitized transport code as the error's cause, and a read such as `messages.fetch` or a GET through `rest.request` retries it at most twice like any other network error. Previously the operation failed with reason `response`, as if Fluxer had sent malformed data, logged a misleading `rest.responseRejected` Warn and reported the raw transport error as an SDK defect, so the read was never retried. A write whose response is cut off still fails with outcome `unknown` and is never sent again
- 1afd073: Preserve HTTP rejection status and cleanup defects when releasing an error-response reader fails, instead of reporting an ordinary network error
- 01caebf: Preserve inherited and non-enumerable command fields during batch registration in both APIs, so supplied guards, argument schemas, cooldowns and rejection callbacks cannot silently disappear

    Snapshot recognized command and cooldown fields before validation and retain those same values, preserving atomic registration and preventing changing getters from replacing validated policies

- 4ce40a1: Release event handler slots and partition keys after a synchronous handler or middleware throw, including when middleware calls next. The failure is reported once and the invocation emits its failure observation without blocking later events

    Keep guards returning false silent under automatic rejection feedback, including the runBot reply default. Rejection counters, Debug records and custom onReject callbacks still receive the denial, while guards returning an explicit deny reason retain their reply

    Include the matched command's canonical name and reported failure in each command router observation, with one observation spanning event and command middleware. Interrupted commands report cancelled, and messages with no command match remain unnamed observations. Command failure metrics use the same name and command spans cover middleware, guards and execution

- 4ce40a1: Retain the gateway command pacing history across Resume within a running client, so reconnecting cannot restart a full send budget while Fluxer still counts the previous session's commands. A fresh Identify starts a new budget

    Withdraw unsent community-count, channel-member-count and member-chunk requests when cancelled or timed out, preventing stale requests from being sent later. Bound internal waiting commands and report queue pressure through the existing busy failures

    Release a cancelled, unsent `gateway.send` command's local queue capacity immediately, so replacement work can wait instead of failing as busy until the pacing window opens. Queued commands are still abandoned on disconnect rather than replayed

    Coalesce outgoing status changes to one unsent update per shard, keeping only the latest intent while the gateway send budget is full. Measure the four-second interval from actual transmission, and avoid retaining timers that already fired during scheduling

    Replace queued member-presence selections with the latest IDs and withdraw an unsent selection when cleared. Start member-selection spacing at actual transmission, so pacing delays cannot flush obsolete selections or clears together

- 4ce40a1: Match a handler's failed HTTP 401 or 403 request by error identity, including wrapped causes, rather than status and Fluxer code. Unknown codes no longer cause duplicate rejection logs, and a handled request keeps its Warn when a different request with the same code fails the handler. A rejection is logged once unless the handler fails more than one second later, after its Warn has already appeared

    Keep credential-key values masked in unsafe REST payload logging when a response exceeds the 65,536-byte read limit, including passwords and cookies in truncated JSON text. Invite-shaped objects in truncated lists also keep their access codes masked, while unrelated diagnostic and provider codes stay readable

    Mask credential patterns in application error names and string codes in log records, failure descriptions, describeError and native Effect log causes and annotations. SDK error JSON also masks names in summarized causes, without changing the original error or its cause

    List Debug for handled failure reports in the error and log code catalogue, alongside the existing unhandled failure levels

- 4ce40a1: Classify failures from OAuth identity, community and connection reads and token introspection as reads in their messages, hints and details, so `errors.isRetryable` can identify eligible transient failures. Code exchange, refresh and revoke calls with unknown outcomes remain unsafe to repeat, and OAuth requests are not retried automatically

    Preserve sanitized transport causes, including safe codes such as `ECONNRESET`, when discovery failures become resource errors and during OAuth calls and buffered or streamed attachment downloads. Raw transport errors and their private text are not retained

    Retain unknown uppercase Fluxer error codes in `details.providerCode` for HTTP 429 failures, including when the required wait exceeds the operation deadline

    Reject raw REST paths whose reserved `/v1` prefix or token-authenticated webhook route names use percent-encoded unreserved characters. Keep route checks case-sensitive and do not decode reserved characters

    Compare pin page ordering and pagination progress at full fractional timestamp precision, with timezone offsets normalized by instant. Equal timestamps still remain equal

    Reject audit message-deletion durations whose milliseconds fall outside the safe integer range, rather than projecting an overflowed value such as `Infinity`, and round other durations to whole milliseconds. The same validation applies to REST audit pages and gateway audit events

- 4ce40a1: Clear a shard's cached communities and dependent resources when partial replay of a saved session falls back to Identify. Clear reads cached during the outage again at `READY`, while retaining replayed observations after a successful Resume

    Make the in-memory test gateway enforce the session's Identify event filtering, including message mention exceptions and filtering retained across Resume. Emitting a dispatch Fluxer would suppress now fails with `ConfigurationError` instead of making an unrealistic test pass

    Keep `MESSAGE_REACTION_ADD` available under automatic filtering when a `messageReactionAddMany` handler is registered, because Fluxer generates reaction batches only from unsuppressed additions. Test reaction batches use the same source filter, including when an explicit list ignores only the generated batch name

- 4ce40a1: Effect supervised children let running handlers, queued handler events and REST requests finish within the parent's drain allowance before closing when the parent stops them, including a move to a larger automatic shard plan. Failure still stops running work without draining

    Supervisor child-run options and default readiness-wait options reject unsupported keys before waiting for the parent or observing readiness. Misspelled keys include a suggested supported name, as do assignment and Identify options

    Both `runBot` entry points mask the normalized token in failure reports before a client exists, including tokens surrounded by whitespace and matching quotes

    Effect `runBot` retains readable token, logging and `reportFailure` settings when an option getter throws. A throwing getter no longer discards a configured log sink, token masking or `reportFailure: false`

- 6eaecbf: Align request text validation with Fluxer's field-specific normalization and UTF-16 limits without rewriting accepted input

    Preserve global rate-limit pauses when error bodies are unavailable and learn server rate-limit buckets with bounded, resource-aware tracking

    Bound complete gateway messages before decoding, including fragmented frames, and reject invalid UTF-8 through the transport

    Keep attachment reads responsive to cancellation and deadlines when sources repeatedly yield empty chunks

    Use ordinary JavaScript and TypeScript extensions inside ESM package scopes while retaining the existing public package entry points

- 1afd073: Preserve native shutdown interruption and cleanup-defect reasons without exposing a connection failure through shutdown. Keep both classifications in the default API's `SdkDefect` reasons
- 7733b23: Ship JavaScript source maps that point to the package's `src/` files instead of embedding a second copy of every source file, which reduces the installed size.
  Stack traces with `--enable-source-maps`, debuggers and go-to-source still resolve to the original TypeScript
- 7733b23: Large sharded bots now start within the default startup deadline. When a client owns several shards and has no `sharding.identify` coordinator, the SDK spaces new-session Identify commands by one second, as before, and now adds one second to the startup deadline for each shard after the first, so this spacing alone never fails startup. An Info record with code `lifecycle.startupDeadline` states the extended deadline
- 7733b23: Keep the original thrown value of an attachment stream cleanup failure that no caller observed. Client shutdown reports up to 64 retained failures with their values, and later ones are counted without their values
- 95ca9f2: The children of a supervisor now share the Fluxer limits that apply to the whole bot account, in both APIs. When one child is rate-limited globally, the parent holds the other children's REST requests until the same time, so they no longer keep sending into the pause and collect more 429 responses. Member requests from all children share the member request limit through the parent. A child that gets no answer from its parent within one second counts only its own member requests and logs `supervisor.memberRequestsLocal` at Warn once. Per-route rate limits stay with each child. A client's first REST request also no longer waits out a global pause while it discovers the Fluxer instance, so it fails at once when the pause outlasts its deadline
- 7733b23: In the default API, a `configure` callback of `supervisor.child.run` that throws or rejects makes `child.run` reject with `SdkDefect` code `application.defect`. Its cause is an `ApplicationError` with source `supervisor child configure`, whose own cause is the original value
- 1afd073: Preserve inherited and non-enumerable client settings in both supervisor child APIs, so an explicitly selected instance is not silently replaced by hosted Fluxer. Reject inherited token and sharding overrides as well as own-property overrides
- ce65b67: The supervisor now logs why before it acts. A child that misses `startupTimeoutMs` logs `supervisor.startupTimeout` at Error before the supervisor shuts down. A child force-terminated after ignoring a stop request logs `supervisor.terminated` at Warn, and one that lost its message channel and kept running logs it at Error before the supervisor shuts down. A child that does not confirm sending Identify within 5 seconds of its permission logs `supervisor.identifyUnacknowledged` at Warn before it is stopped. A failed read of a child's output, which ends forwarding of that stream while the child keeps running, logs `supervisor.outputFailed` at Warn with the error. A failed message send to a child now keeps its error in the `supervisor.spawnFailed` record
- 0b7c49f: A supervisor with `totalShards: "auto"` now completes its move to a larger plan when a child's shard asks to start a session, or reports one it just started, while every child stops for the move. Either message previously failed the whole supervisor with reason `protocol` instead of moving. A request during the move stays unanswered until its stopping child withdraws it, and an Identify that a child sent after its permission still counts, so the larger plan's first Identify waits `identify.minimumSpacingMs` after it
- 01caebf: Treat runner-initiated client closure as normal when stopping a bot, while preserving run and cleanup failures

    Preserve combined native failures and default-API `SdkDefect` reasons when an operation and cleanup both fail

- 37612fd: The test clients of both testing entry points now see every unhandled failure, whatever their logging settings. Previously `failures()` and the shutdown check read failures from the captured log records, so a test client with a logging level above `error` or a silent `events` or `commands` category hid a broken handler, and shutdown passed. A failure repeated within the log deduplication window also appeared in `failures()` only once, and shutdown then rejected for the summary of the suppressed repeats. Each failure now appears in `failures()` once and counts for shutdown, while `logs()` still follows the logging settings
- 0bca1c9: The `idle()` and `say` waits of both testing entry points now also wait for received events whose handler has not started yet. Previously they counted only handlers that were running, so a wait could settle between two invocations while emitted events still waited in a handler's queue, and a test then asserted before its handler ran. This happened mostly with Effect API handlers, which run on the registering caller's scheduler
- 1afd073: Capture message targets, search scopes and traversal bounds, pin and reaction-user cursors, and reaction emoji identities once before validation and dispatch, preventing later caller-controlled property reads from changing an accepted request
- 1afd073: Keep webhook create and edit requests aligned with the settings that passed local validation
