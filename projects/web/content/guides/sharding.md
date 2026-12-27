---
title: Shard and supervise a bot
navTitle: Sharding
description: Split a large bot across gateway connections and processes, and resume sessions after a restart
---

A [shard](/docs/glossary/#shard) is one [gateway](/docs/glossary/#gateway) connection that carries the events of part of the bot's communities, which Fluxer's API calls [guilds](/docs/glossary/#guild). A bot starts with one connection, which is enough for up to 2,500 communities. Fluxer allows at most 2,500 communities per shard and refuses to start a new session, the gateway login of one shard, above that with close code 4011 (sharding required)

## Let the SDK choose the shard count

Set `sharding: "auto"` and keep everything else the same. At the first connect, the SDK asks Fluxer how many shards it recommends for the bot and opens that many, all in this process. Fluxer recommends one shard for every 1,000 communities, which leaves room below its ceiling, because communities do not split evenly across shards. The [`fluxerly verify`](/docs/cli/) command shows the same number

```ts
import { runBot } from "@neontechspace/fluxerly"

await runBot({
    token: process.env.FLUXER_BOT_TOKEN,
    sharding: "auto",
    events: {
        messageCreate: ({ message, reply }) => {
            if (message.content !== "!ping") return undefined
            return reply("Pong!")
        },
    },
})
```

Handlers and commands work the same on every shard. The `client.shards` list shows the shards this client owns, and a handler registered with `client.on` receives an `EventContext` third argument whose `shardId` names the shard that delivered the event

A `runBot` handler finds the same object in its `context` field. Fluxer checks a shard's community count when it starts a new session, not while it runs. When Fluxer refuses a session with close code 4011, the SDK moves every shard to a larger plan in the same process, so the bot keeps running

A bot without `sharding` settings makes the same move from its one shard when Fluxer refuses it with 4011, so it keeps running too. Until it sets `sharding: "auto"`, each start first opens a session that Fluxer refuses before the move. An explicit `totalShards`, including 1, never moves

Each `client.shards` entry has a `sessionEpoch` number, which stays the same across a Resume and changes whenever that shard starts a new session, including after a move. A changed value means the shard's events in between may have been missed, and Fluxer then sends each of its communities again through `guildCreate`, so state kept from events can be rebuilt there

The `EventContext` also carries `sessionEpoch`, fixed when the client accepted the event, so an event still waiting in a handler's queue keeps its own session. Compare `context.sessionEpoch` rather than the shard's current value, and keep the last value seen per community, since one shard serves many communities

<details>
<summary>Details of automatic sizing</summary>

The SDK reads the recommended number from `GET /gateway/bot` under its own deadline, as long as `connection.startupTimeoutMs`, and supports 1 through 16,384 shards. The shards then start one second apart, and the startup deadline grows by one second for each shard after the first. A shard opens its connection shortly before its turn to start a session, so a bot with hundreds of shards does not keep connections waiting until Fluxer closes them

Until the number is known, `client.shards` and `diagnostics().shards` are empty. A failed read fails startup like a connection failure

When Fluxer closes a shard with 4011 while the client runs, the SDK asks for the number again and moves every shard to a larger plan: The recommended number or 2.5 times the old one, whichever is larger. An older self-hosted server recommends one shard for every 2,500 communities, which leaves no room, so the second rule keeps such a bot running too. Every shard then starts a new session, so events sent during the move are missed, and the community caches fill again from the new sessions

The move is logged once at Warn with code `lifecycle.resharded` and the old and new totals. After 3 moves within an hour, or at 16,384 shards, the next 4011 closure ends the client with a `ConnectionError`, as it does for an explicit `totalShards`

Automatic sizing suits one process that owns every shard. Processes that split shards between them need an explicit total, unless the [supervisor](/docs/sharding/#run-shards-in-several-processes) sizes the plan for them

</details>

## Events every shard receives

Fluxer sends an entrance sound (`entranceSoundPlay`) and a sound played in a call (`voiceChannelEffectSend`) to the bot's account, so every shard of a sharded bot receives a copy. The SDK delivers each of them once, on the shard that owns the community, and on shard 0 for a private call. A client that runs only some shards receives them for the communities of its own shards. The `raw` event still shows every copy

## Command pacing across reconnects

Outgoing presence, member requests, counts and `gateway.send` commands share a rolling send budget on each shard. A Resume within the same running client retains that send history, so reconnecting does not allow a second burst in the same window. A fresh Identify starts a new session and clears the history. Heartbeats, Identify and Resume bypass ordinary command pacing

Waiting custom commands fail when the connection is lost and are not replayed. Retained presence intent is published on the next ready connection using its latest value. Send history is kept in memory only and is not part of a saved session snapshot

## Resume after a restart

A restarted bot normally starts new sessions and misses the events sent while it was down. Fluxer keeps a disconnected session for 60 seconds. A session store saves each connected shard's session at shutdown and offers it at the next startup, so a quick restart, such as a deploy, can resume and receive the missed events within Fluxer's replay limits

```ts
import { fileSessionStore, runBot } from "@neontechspace/fluxerly"

await runBot({
    token: process.env.FLUXER_BOT_TOKEN,
    sharding: { totalShards: "auto", sessions: fileSessionStore("sessions") },
    events: {
        messageCreate: ({ message, reply }) => {
            if (message.content !== "!ping") return undefined
            return reply("Pong!")
        },
    },
})
```

The `fileSessionStore` function keeps each shard's snapshot in its own file in the given folder, relative to the current working directory, and replaces a file only once its new contents are fully written. A snapshot contains the session ID, which lets the token resume the session, so keep the folder out of version control and readable only by the bot's account

Separate processes need separate folders unless their shard IDs never overlap. The store works with one shard as well: Pass `{ totalShards: 1, sessions: fileSessionStore("sessions") }`. To keep snapshots elsewhere, such as in a database, pass an object with `load` and `save` methods instead, as the [`SessionStore`](/docs/api/js-ts/sharding-and-supervision/#sessionstore) reference describes

<details>
<summary>When a saved session is not used</summary>

Resumable snapshots are saved only during a clean shutdown, after each socket has closed. Before a shard resumes a snapshot, it marks the stored one as used, so a crash leaves no resumable snapshot and the same snapshot is never resumed twice. A snapshot at least 60 seconds old, a malformed or used one, or one for another gateway address is ignored and logged at Warn

When shutdown stops accepting events, new dispatches no longer advance the saved sequence or update gateway caches. A command refused during the drain can reach the restarted bot if Fluxer still holds the session and replays the command. A command already accepted before the drain is not retried if its handler fails or runs out of time

A failed `load` or `save`, or one that takes longer than 5 seconds, is logged in full at Error. In every case the shard starts a new session, so a store problem never stops the bot. If Fluxer no longer holds the session, the resume fails and the shard starts a new session as it would after any lost connection

If only part of the saved session's replay arrived first, the shard clears those cached community observations and their dependent resources before starting the new session. Reads cached during that wait are cleared again at READY. A successful resume retains the replayed observations

Resume replays most missed dispatches but sends no fresh community snapshot. Once every shard is ready, the SDK refills the enabled community, role and channel caches through REST, one request at a time, and logs `lifecycle.cacheRefill`. Set `sharding.refillCaches` to `false` to keep only observations from replay, later events and requests

</details>

## Enable gateway stream compression

High-traffic shards can opt into persistent transport compression by setting `gateway: { compress: "zstd-stream" }` (the default is `false`). Each shard maintains one streaming zstd decompression context for the lifetime of its socket and resets it cleanly on reconnect, shrinking bandwidth for busy communities without changing event decoding

## Coordinate REST rate limits across hosts

Within one supervisor, global rate limits and member-chunk limits already flow through the parent. When separate hosts or independent processes share the same bot token, pass a `RateLimitCoordinator` through `rest.rateLimitCoordinator` so every process shares bucket pacing and global rate-limit pauses

Fluxerly ships a zero-dependency HTTP/JSON coordinator server and client for multi-host deployments:

```ts
import {
    createHttpRateLimitCoordinator,
    createRateLimitCoordinatorServer,
    runBot,
} from "@neontechspace/fluxerly"

// On the coordinator sidecar process
const authToken = process.env.COORDINATOR_TOKEN
const auth = authToken ? { authToken } : {}
const server = createRateLimitCoordinatorServer({
    host: "127.0.0.1",
    port: 41234,
    ...auth,
})
const url = await server.start()

// On each bot worker process
const coordinator = createHttpRateLimitCoordinator({
    url,
    ...auth,
    timeoutMs: 250,
})

await runBot({
    token: process.env.FLUXER_BOT_TOKEN,
    rest: {
        rateLimitCoordinator: coordinator,
        coordinatorTimeoutMs: 250,
    },
})
```

Coordinator calls never block Fluxer traffic if the sidecar has trouble. When a call exceeds `rest.coordinatorTimeoutMs` (default `250` ms, bounds 10 through 30,000 ms) or the sidecar is unreachable, the client logs `ratelimit.coordinatorUnavailable` at Warn at most once a minute and falls back to local pacing. The built-in server bounds JSON body size (`maxBodyBytes`, default 8,192 bytes) and checks `authToken` in constant time

The server follows Fluxer's refills for all hosts together, as each client does on its own. Every immediate grant includes a `requestId`, and both clients echo it in the matching report. The server counts a grant as in flight until that report arrives, so it adds back only the requests that no other host may have used. When a shared bucket runs out, one host tests whether capacity has returned. The ID stays between the client and coordinator

A grant can stay without a report, such as after a crash, a cancelled call or a lost response. The server then counts it as possibly spent for up to 30 seconds and lets one request at a time test the next refills. It tracks at most 2,048 grants without a report

Custom HTTP clients should copy the grant's `requestId` into the matching report. A report without it can only lower what the server believes is free. Bot hosts before 1013.0.0 send no ID, so they still wait for the full reset of a shared bucket. Upgrade the server and the bot hosts to get the shorter waits

A custom `RateLimitCoordinator` needs no change. One that returns a `requestId` with every immediate grant can match reports to grants and count requests in flight the same way. When a newer rate limit holds a granted request back, the client keeps a grant with an ID for up to 5 seconds instead of asking for another

Reports run in the background. Shutdown cancels outstanding reports and waits up to the coordinator timeout for cleanup

## Warm caches across restarts with snapshots

Resuming a session replays missed dispatches, and a persistent cache snapshot store avoids cold cache misses immediately after a restart. Pass `cache.snapshotStore` with `createFileCacheSnapshotStore(directory)` or a custom `CacheSnapshotStore` backed by Redis or SQLite:

```ts
import { createFileCacheSnapshotStore, fileSessionStore, runBot } from "@neontechspace/fluxerly"

await runBot({
    token: process.env.FLUXER_BOT_TOKEN,
    sharding: { totalShards: "auto", sessions: fileSessionStore("sessions") },
    cache: {
        guilds: true,
        roles: true,
        channels: true,
        members: { maxEntries: 10_000 },
        snapshotStore: {
            store: createFileCacheSnapshotStore("cache-snapshots"),
            hydrateOnConnect: true,
            persistOnShutdown: true,
            intervalMs: 60_000,
            maxSnapshotAgeMs: 300_000,
        },
    },
})
```

The file store writes atomically through mode `0600` temporary files inside a `0700` directory and preserves `BigInt` permission fields with `serializeCacheSnapshot` and `deserializeCacheSnapshot`

By default, imports skip entries that conflict with gateway events or REST observations. When a community is removed or becomes unavailable, imports also skip its messages and any messages without a community ID

The client keeps a bounded history of message changes. When the history fills, imports can skip whole channels or all messages to avoid restoring stale copies. Clearing the message cache resets that history. Passing `overwriteExisting: true` to `client.cache.importSnapshot` can restore deleted messages

For manual transfers, call `client.cache.exportSnapshot()` and `client.cache.importSnapshot(snapshot, { overwriteExisting?, maxAgeMs? })`. Pair warm caches with `getOrFetch` (on `messages`, `guilds`, `channels`, `members`, `users` and `directMessages`) and `roles.getAllOrFetch` so concurrent cache misses for the same key share one REST request

## Choose the shards explicitly

A fixed plan splits shards between processes or hosts. Each process uses the same `totalShards` and its own non-overlapping `shardIds`

```ts
import { runBot } from "@neontechspace/fluxerly"

const shardIds = (process.env.SHARD_IDS ?? "0,1").split(",").map(Number)

await runBot({
    token: process.env.FLUXER_BOT_TOKEN,
    sharding: { totalShards: 4, shardIds },
    events: {
        messageCreate: ({ message, reply }) => {
            if (message.content !== "!ping") return undefined
            return reply("Pong!")
        },
    },
})
```

Start this file twice, once with `SHARD_IDS=0,1` and once with `SHARD_IDS=2,3`. Shard 0 also receives direct messages and owns private-call voice signaling (`guildId: null` and `voice.leaveCall`), so only the process that owns shard 0 handles them. Handle `shardReady` or call `client.gateway.getReadyInfo(shardId?)` and `client.gateway.getSessionId(shardId?)` to inspect per-shard READY metadata. Omit `shardIds` to own every shard in one process

To find the process that owns a community, pass its guild ID and the total to `snowflakes.shardFor(guildId, totalShards)`, which returns the shard Fluxer routes it to. Inside a process, `client.shardIdForGuild(guildId)` returns the local shard for that community, or `undefined` when another process owns it

<details>
<summary>Coordinate new sessions across processes</summary>

Fluxer limits how quickly a bot may start or resume sessions: 300 Identify and Resume commands together per IP address and 6 new sessions per shard in each 60 seconds. One client spaces its own shards' Identify commands by one second, but not its Resume commands, and separate processes do not know about each other. When Fluxer rate-limits Identify (opcode 2) with a `RATE_LIMITED` dispatch carrying `retry_after` followed by close code 4008, the SDK emits the typed `rateLimited` event, waits at least that delay and reconnects cleanly rather than counting it as a protocol failure

Pass `sharding.identify` with a `permit(shardId, totalShards, signal)` function, backed for example by a shared lock service, to make every process wait for its turn. The SDK calls it before it opens a shard's connection for a new session, never before a resume. Resumes still count toward Fluxer's limit, so leave room for them when spacing permits. After the permit resolves, the SDK opens the connection and sends Identify as soon as that connection is ready. The coordinator then owns the pacing, so it should space its permits

Once the bot has started, waiting for a permit does not count against a reconnection attempt. During startup it counts against `connection.startupTimeoutMs`. The SDK asks for one permit at a time, so a slow one also holds up the shards behind it, and one that has not settled after two minutes counts as rejected. Give the lock service call its own shorter timeout and reject the permit when it runs out

Other gateway limits are shared by every client on one source IP address. Each Fluxer gateway node allows 256 open connections and 6,000 client payloads in each fixed 60-second window, counting heartbeats, session commands and traffic from other bots on that address. The SDK paces application commands per session, so many busy shards on one address can reach the payload limit together. Fluxer closes such a connection with code 4008. When a close with that code repeats, spread shards across outbound addresses or lower their combined traffic before adding more workers

A rejected permit is logged at Error and retried like a connection failure. The [`IdentifyCoordinator`](/docs/api/js-ts/sharding-and-supervision/#identifycoordinator) reference describes the timing. Children of the [supervisor](/docs/sharding/#run-shards-in-several-processes) below are paced by their parent and cannot set `sharding.identify`. To share the budget with other hosts, pass the same coordinator to the supervisor's `identify.coordinator` option, and the parent asks it before each child's new session

</details>

## Run shards in several processes

The [supervisor](/docs/glossary/#supervisor) starts several Node.js child processes, gives each its shards, restarts children that crash and stops them all on shutdown. Use it when one process is not enough, for example to spread a large bot over several CPU cores. One process can already own several shards, so smaller bots do not need it

Save the parent as `supervisor.js`. With `totalShards: "auto"` it asks Fluxer for the recommended number of shards at start, as `sharding: "auto"` does, and splits them evenly across up to `processes` children, with at least one shard per child. That needs the bot token in the parent too

```ts
import { describeError, supervisor } from "@neontechspace/fluxerly"

const workers = supervisor.create({
    entry: new URL("./shard-worker.js", import.meta.url),
    token: process.env.FLUXER_BOT_TOKEN,
    totalShards: "auto",
    processes: 2,
})

const stop = () => {
    workers.shutdown().then(undefined, (defect: unknown) => {
        console.error(describeError(defect))
        process.exitCode = 1
    })
}
process.once("SIGINT", stop)
process.once("SIGTERM", stop)

const started = await workers.start()
const closed = started.isOk() ? await workers.waitForClose() : started
process.removeListener("SIGINT", stop)
process.removeListener("SIGTERM", stop)
if (closed.isErr()) {
    console.error(describeError(closed.error))
    process.exitCode = 1
}
```

The supervisor, unlike `runBot`, does not set the exit status, so the parent sets `process.exitCode` itself when the supervisor fails

Save each child as `shard-worker.js`. It creates its client through `supervisor.child.run`, registers the bot's commands and handlers in `configure`, and runs until the parent stops it. It sets a failing exit status too, so the parent can see that the child crashed

```ts
import { commands, describeError, supervisor } from "@neontechspace/fluxerly"

const result = await supervisor.child.run({
    token: process.env.FLUXER_BOT_TOKEN,
    configure: ({ client }) => {
        commands
            .create({ prefix: "!" })
            .registerMany({
                ping: { execute: ({ reply }) => reply("Pong!") },
            })
            .attach(client)
    },
})
if (result.isErr()) {
    console.error(describeError(result.error))
    process.exitCode = 1
}
```

Start the parent with `node --env-file=.env supervisor.js`. Children inherit its environment and Node.js flags, so they read the same token. With TypeScript, point `entry` at `shard-worker.ts`

The supervisor installs no signal handlers of its own, which is why the parent handles SIGINT and SIGTERM and calls `shutdown()`. That asks every child to stop, waits for them to exit and force-terminates a child that takes longer than 5 seconds

In both APIs, a child stopped by the parent first lets running handlers, queued handler events, running scheduled tasks and REST requests finish for up to 4 seconds, one second less than `shutdownTimeoutMs`. The same drain applies to children stopped while an automatic plan grows

A child stopped by its own failure or a lost parent message channel cancels running work without draining. Each child's output appears in the parent's output with a `[shard N]` or `[child id]` label, and the parent logs child starts, exits, crashes and restarts. Under systemd, add `KillMode=mixed` as described in [deploying](/docs/deploying/)

A successful `start()` means every child accepted its shards and finished `configure`, not that every gateway session is ready. Use `workers.waitForReady()` to wait for connected sessions and `workers.status()` for a snapshot of each child. The Effect entry point exports a `supervisor` with the same options

Unknown keys in supervisor creation, assignment, restart, Identify and child-run options fail with `ConfigurationError`, with a suggested name when one is close. Child-run options are checked before waiting for the parent. The default API also checks the options passed to `waitForReady`, which accepts only `signal`. The Effect wait is cancelled by interruption instead

To resume sessions across a deploy, give each child the [session store](/docs/sharding/#resume-after-a-restart) from above through `clientOptions: { sharding: { sessions } }` in `supervisor.child.run`. The parent still assigns the shards, so `sessions` and [`refillCaches`](/docs/sharding/#resume-after-a-restart) are the only sharding settings a child accepts

Some of Fluxer's limits apply to the whole bot account rather than to one process, so the children share them through the parent:

- When Fluxer pauses every request of the account with a global rate limit, the child that learns of it tells the parent, and the parent holds the other children's REST requests until the same time. A request that cannot wait that long fails at once with reason `rateLimit` and `retryAfterMs`
- Fluxer accepts 12 member requests per account in 10 seconds and drops the rest without an answer. Each child asks the parent before `members.iterateChunks` sends a request, and the parent allows at most 12 in any 11 seconds across all children. A request past that fails at once with reason `rateLimit` and `retryAfterMs`. A member request sent with `gateway.send` counts too but is never refused

A child that gets no answer from the parent within one second counts only its own member requests and logs `supervisor.memberRequestsLocal` once. Per-route rate limits stay with each child unless a shared [`RateLimitCoordinator`](/docs/sharding/#coordinate-rest-rate-limits-across-hosts) is configured, and processes outside this supervisor that use the same token are not counted

### Typed JSON IPC, rolling restarts and watchdog

- **Typed JSON IPC:** Register handlers inside `configure` with `ipc.handle(topic, handler)`, then route requests from the parent or any child with `broadcast(topic, payload?, options?)` or `requestForGuild(guildId, topic, payload?, options?)`. Payloads and replies are capped at 262,144 UTF-8 JSON bytes and report failures with `SupervisorIpcError` (`supervisor.ipc.<reason>`)
- **Targeted and rolling restarts:** Call `workers.restartChild(childId, options?)` to recycle one worker or `workers.rollingRestart({ maxUnavailable, delayBetweenMs })` to replace every child in waves without consuming the crash-restart budget. Each worker stops before its replacement starts, pausing only that worker's shards while it recycles (bounded by `maxUnavailable`, so a single-worker deployment goes offline briefly during replacement)
- **Stale-diagnostics watchdog:** Set `watchdogMs` on `supervisor.create` (at least `2 * diagnosticsIntervalMs`, or `false` to disable). When a child whose event loop freezes stops reporting diagnostics, the supervisor logs `supervisor.watchdogTimeout` and restarts it automatically

```ts
import type { Client, Supervisor, SupervisorChildIpc } from "@neontechspace/fluxerly"

interface GuildSummary {
    readonly owned: boolean
    readonly guild: string | null
}

// Inside shard-worker.js configure({ client, ipc })
export function registerSummaryHandler(client: Client, ipc: SupervisorChildIpc) {
    ipc.handle<{ readonly guildId: string }, GuildSummary>("guild.summary", ({ guildId }) => ({
        owned: client.shardIdForGuild(guildId) !== undefined,
        guild: client.guilds.get(guildId)?.name ?? null,
    }))
}

// From the parent supervisor or another child via ipc
export async function inspectAndRoll(workers: Supervisor) {
    const summary = await workers.requestForGuild<GuildSummary>("123456789012345678", "guild.summary", {
        guildId: "123456789012345678",
    })
    const rolled = await workers.rollingRestart({ maxUnavailable: 1, delayBetweenMs: 2_000 })
    if (rolled.isErr()) return rolled
    return summary
}
```

<details>
<summary>Shard plans and assignments</summary>

A numeric `totalShards` fixes the total. Use `processes` for a number of children, `shardsPerProcess` for a number of shards per child, or `assignments` to name each child and its shards, such as `[{ id: "a", shardIds: [0, 1] }, { id: "b", shardIds: [2, 3] }]`

Children created by `processes` or `shardsPerProcess` are named `process-0`, `process-1` and so on, and each owns a contiguous block of shards. An automatic plan is sized at `start()`, and restarts keep it. When the recommended number cannot be read, `start()` fails with `SupervisorError` reason `shardCount`

With `totalShards: "auto"`, a child's close code 4011 makes the supervisor stop every child, read the recommended number again and start children for a larger plan, logging a `supervisor.resharded` record. A numeric total stays fixed and follows the restart policy. After 3 such moves within an hour the supervisor fails instead. With `totalShards: "auto"`, the `instance` and `transport` options select the Fluxer instance and HTTP implementation for the count, as they do for a client

</details>

<details>
<summary>Restart limits and timeouts</summary>

A child that exits unexpectedly is replaced by default, up to `maxAttempts` times in a row (default 3), with a delay that starts at `minDelayMs` (default 1 second) and doubles up to `maxDelayMs` (default 30 seconds). Adjust them with `restart: { maxAttempts: 5 }`, for example

A child that ran for `healthyResetMs` (default 60 seconds) after finishing `configure` gets its full budget and the first delay back, so only a crash loop uses up the attempts. When a child uses up its attempts, the supervisor fails and stops the other children. With `restart: false`, the first unexpected exit does the same

Each child has `startupTimeoutMs` (default 30 seconds) to accept its assignment and finish `configure`, and `shutdownTimeoutMs` (default 5 seconds) to exit after a stop request. The parent logs why before it acts: `supervisor.startupTimeout` when a child misses its startup time, `supervisor.terminated` before it force-terminates a child and `supervisor.identifyUnacknowledged` when a child does not confirm a session start, which stops that child

The parent's Identify queue counts against each child's `connection.startupTimeoutMs`. With many shards, set it in `clientOptions` to at least 55,000 ms, which covers Fluxer's 25-second session start, plus the total shard count times `identify.minimumSpacingMs`. The supervisor's `startupTimeoutMs` covers configuration and automatic shard counting, not gateway readiness

When reading a child's output fails, `supervisor.outputFailed` records the error and that stream is no longer forwarded. A replacement is a new process with a new client. A crash leaves no resumable session, so the replacement starts new sessions. The [`SupervisorOptions`](/docs/api/js-ts/sharding-and-supervision/#supervisoroptions) reference lists every setting, including `childOutput`, `childEnvironment` and `execArgv`

</details>

## Watch the bot's health

A connected shard can still have a stopped subscription. The [application supervision guide](/docs/application-supervision/) shows how to watch the connection and a critical subscription together, and how to decide between failing and restarting. Across processes, `workers.status()` reports each child's process state, its latest connection state and its latest `diagnostics`: The child client's gateway latency, shard states, REST queue, cache use, event queue depth (`diagnostics().events.queuedEvents` and `queuedBytes`) and counters, sent every 5 seconds by default (`diagnosticsIntervalMs`). The `restart` option replaces a child process that exits, and `watchdogMs` replaces a child whose diagnostics go stale

Pass `hungHandlerMs` on any `client.on` or `runBot` event or command handler to log `events.handlerHung` at Warn whenever a callback runs longer than the threshold without interrupting it

In the Effect entry point, [`FluxerClient.layer`](/docs/api/effect/fluxerclient/) and `FluxerClient.layerConfig` accept `shutdownDrainMs` to drain running handlers, scheduled tasks and REST requests before Scope teardown. Both `sharding.sessions` and `sharding.identify` also accept Effect-native `EffectSessionStore` and `EffectIdentifyCoordinator` hooks (returning either an Effect or a Promise) so shard lifecycle hooks participate directly in the application's Effect services and interruption
