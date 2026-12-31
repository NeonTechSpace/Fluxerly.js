---
title: See what a bot is doing
navTitle: Logging & debugging
description: Read the default log output, adjust levels and categories, and send records to an existing logger
---

Every client prints what it is doing by default: Startup, each [shard](/docs/glossary/#shard) (gateway connection) becoming ready, lost connections with their close code and next step, long rate-limit waits, shutdown, and every application error with its name, string `code`, message, stack, cause chain up to four levels and the first ten errors of an `AggregateError`. Other properties of an error, such as a `status` or a request ID, are not printed. The original error stays unchanged on `FailureReport.error` for an `onError` hook. Adjust the level for the whole client or one area, turn on Debug records while investigating, or send records to an existing logger. Records mask the bot token, the credential forms Fluxer uses and common credential names, such as Authorization headers, client secrets, passwords and cookies. A secret of another service that a bot logs itself may not be recognized, so keep such secrets out of error messages

## Read the default output

On a terminal the client prints one readable line per record: Time, level icon and name, category, the record's code in brackets, a message and its facts. Warnings and errors go to standard error, everything else to standard output. Success milestones such as `lifecycle.ready`, `lifecycle.connected`, `lifecycle.sessionRestored`, `lifecycle.drained` and `lifecycle.shutdownComplete` show `✓`, other Info records show `ℹ`, warnings show `▲` and errors show `✖`. A two-shard bot that starts, loses one connection and stops prints lines like these

```text
2026-09-27 03:14:20.850 ℹ INFO  lifecycle  [lifecycle.starting] Starting Fluxerly <version> for fluxer.com with 2 shards version=<version> instance=fluxer.com shards=2 totalShards=2
2026-09-27 03:14:20.853 ℹ INFO  lifecycle  [lifecycle.startupDeadline] Startup of 2 shards may take up to 31.0 s: The configured 30.0 s (connection.startupTimeoutMs) plus 1 s per additional shard, because the SDK starts shard sessions 1 s apart. Sending Identify adds up to 25 s while Fluxer starts the session startupTimeoutMs=31000 configuredMs=30000 shards=2 identifyWaitMs=25000
2026-09-27 03:14:20.891 ✓ INFO  lifecycle  [lifecycle.ready] Shard 0 is ready shardId=0 attempt=1 durationMs=36 mode=identify shards=2
2026-09-27 03:14:21.890 ✓ INFO  lifecycle  [lifecycle.ready] Shard 1 is ready shardId=1 attempt=1 durationMs=35 mode=identify shards=2
2026-09-27 03:14:21.891 ✓ INFO  lifecycle  [lifecycle.connected] Connected to Fluxer as MyBot in 1520 communities communities=1520 shards=2
2026-09-27 03:14:22.233 ▲ WARN  lifecycle  [lifecycle.connectionLost] Shard 1 lost its connection. Close code 4000 (UNKNOWN_ERROR): The gateway reported an unspecified error. Reconnecting and resuming the session in 755 ms shardId=1 closeCode=4000 attempt=1 delayMs=755 reason=closed classification=closed next=resume
2026-09-27 03:14:22.999 ✓ INFO  lifecycle  [lifecycle.ready] Shard 1 resumed its session after 766 ms offline shardId=1 attempt=2 durationMs=1 mode=resume shards=2
2026-09-27 03:14:23.737 ℹ INFO  lifecycle  [lifecycle.stopRequested] The signal passed to runBot was aborted, so the bot is shutting down
2026-09-27 03:14:23.739 ℹ INFO  lifecycle  [lifecycle.shutdown] Shutting down
2026-09-27 03:14:23.742 ✓ INFO  lifecycle  [lifecycle.shutdownComplete] Shutdown complete in 3 ms durationMs=3
```

When a stream is not a terminal, such as under a process manager or in a container, its records are printed as one JSON object per line instead. Standard output and standard error decide separately. Set `format` to choose explicitly, or set the `FLUXERLY_LOG_FORMAT` environment variable to `pretty` or `json` for a client without `format`. A [supervisor](/docs/glossary/#supervisor) forwards child records as JSON and reconstructs the same pretty lines, including `Hint`, `Retry` and `Validation` rails, in the format of the stream they go to

Readable output uses ANSI color, Unicode icons and vertical gutter rails on a terminal, falling back to ASCII symbols when Unicode is unavailable and to plain text without icons or rails when color is off. Set `FLUXERLY_LOG_COLOR` to `1`, `true`, `yes` or `on` to force color, or to `0`, `false`, `no` or `off` to turn it off. Any non-empty `NO_COLOR` value, such as `NO_COLOR=1`, disables color even when `FLUXERLY_LOG_COLOR` is set, while an empty `NO_COLOR=""` leaves automatic color enabled. Setting `FORCE_COLOR=0` or `TERM=dumb` disables automatic color. Standalone formatting with `describeError(error, { color: "auto" })` or `report.describe({ color: "auto" })` follows the same terminal and environment rules on standard error, and defaults to plain text (`color: false`)

A failed handler is printed at Error with its message, stack and cause chain, because the error came from the bot's own code. When the indented error follows on the next line, the header line omits the duplicated error summary. Stack frames inside the SDK and Effect collapse into one line so the bot's own frames stand out

Error names, application error codes, messages and stacks (including causes) mask recognized credentials automatically:

- **Headers and key-value secrets:** `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie` and `X-API-Key` headers, plus values after names ending in `token`, `secret`, `password`, `passwd`, `secretAccessKey`, `privateKey` or API keys (`api_key`, `apiKey`, `X-API-Key`), whether written as `password=x`, `"apiKey": "x"`, `secret: 'x'` or inside printed objects
- **Protocol and OAuth secrets:** Voice keys such as `e2eeKey`, ICE credentials, OAuth authorization codes, PKCE `codeVerifier` values and signed JSON tokens such as JWTs
- **Sensitive URL parts:** URL usernames and passwords, invite codes, webhook tokens and signed-link signatures (`X-Amz-Signature`, `X-Goog-Signature`, Azure `sig`, Google `Signature` and Fluxer attachment `hm`), including after a URL is split into an object

Short values written in prose (such as `token: abc`), secrets from other services under unlisted names, raw `Buffer` or `Uint8Array` bytes (printed as numbers), and custom context such as Effect log annotations or a `ConfigurationError` hint can remain readable, so keep secrets out of them

```text
2026-09-26 21:27:52.689 ✖ ERROR events     [events.handlerFailed] The messageCreate handler failed event=messageCreate subscriptionId=messageCreate#1 messageId=1456074443980800005 channelId=1456074443980800002 guildId=1456074443980800001
    │ ✖ TypeError: Cannot read properties of undefined (reading 'content')
    │   at messageCreate (file:///srv/bot/bot.js:3:78)
    │   ... 9 SDK and Effect frames hidden
```

An expected SDK error, such as a rejected request, prints its code, hint, safe details, retry guidance (`Retry:`) and any Fluxer field rejections (`Validation:`) instead of stack frames. For a missing permission, the hint and `requiredPermissions` name the permissions Fluxer checks for the operation, because Fluxer does not report which one is missing

```text
2026-09-26 21:27:52.804 ✖ ERROR events     [events.handlerFailed] The messageCreate handler failed event=messageCreate subscriptionId=messageCreate#1 messageId=1456074443980800006 channelId=1456074443980800002 guildId=1456074443980800001
    │ ✖ MessageError [message.send.rejected]: Message send failed: Fluxer reports that the bot lacks a required permission (MISSING_PERMISSIONS, HTTP 403)
    │   → Hint: The bot needs Send messages for this operation. Grant it to the bot's role in the community settings or the channel's permission overrides. Embeds need Embed links, files need Attach files, polls need Create polls. In a thread, Send messages in threads in the parent channel replaces Send messages
    │   Details: operation=send reason=rejected outcome=rejected status=403 apiError=MISSING_PERMISSIONS apiCode=missingPermissions requiredPermissions=["SendMessages"]
    │   ↻ Retry: Do not retry unchanged
```

When Fluxer rejects individual request fields, a `Validation:` rail lists each field path, Fluxer validation code and explanation under `Retry:`, such as `embeds.0.title [CONTENT_EXCEEDS_MAX_LENGTH]: Submitted text exceeds Fluxer's limit`

A 401 or 403 rejection waits up to one second for its handler to finish. If the handler fails with that same rejection, directly or in its cause chain, before the Warn is logged and no `onError` hook is configured for that failure, only the handler's failure record appears. A handler that fails more than one second later also logs its failure, because the `rest.rejected` Warn has already appeared

Different requests with the same status and code remain separate rejections

When the handler handles such a rejection itself, or passes it to an `onError` hook, the `rest.rejected` Warn still appears, because it usually points at a token or permission problem that persists. Repeats of it [collapse](/docs/logging/#collapse-repeated-errors) like other Warn records. Each REST record also carries a monotonic per-client `requestId` (`#1` in colored output, `requestId=1` in plain text and JSON) to correlate attempts, retries, rate-limit waits, rejections and payload traces for one request, and actionable warnings render their top-level `hint` on an indented `→ Hint:` line

```text
2026-09-26 21:27:52.802 ▲ WARN  rest       [rest.rejected] POST /channels/:id/messages was rejected for channel 1456074443980800002: Fluxer reports that the bot lacks a required permission (MISSING_PERMISSIONS, HTTP 403) #1 route=/channels/:id/messages status=403 method=POST apiError=MISSING_PERMISSIONS
    → Hint: Grant the bot's role Send messages in this channel, plus Embed links or Attach files when the message has them, in the community settings or the channel's permission overrides
```

## Look up a record code

Every record has a stable code, shown in brackets in readable output. The [error and log codes](/docs/codes/) page lists every code with its meaning and next step. These Warn records often surprise a new bot:

| Code | Meaning |
| --- | --- |
| `rest.rejected` | Fluxer rejected a request with HTTP 401 or 403, usually a token or permission problem, or a webhook client's token with HTTP 404. It is logged even when the application handles the Result. A handler that fails with the rejection within one second and has no `onError` hook logs only its own failure record. A later failure logs both. A bot that expects these rejections can set the `rest` [category](/docs/logging/#choose-levels-and-categories) to `error` |
| `rest.responseRejected` | A successful response to an SDK operation did not match the expected shape. The failing field is in `fields.field` |
| `sdk.unknownEnvironmentValue` | The `FLUXERLY_LOG_FORMAT` or `FLUXERLY_LOG_COLOR` variable has a value the SDK does not recognize, so it is ignored |

## Choose levels and categories

The default level is `info`. Set `level` for the whole client and `categories` for single areas. The categories are `lifecycle`, `gateway`, `rest`, `ratelimit`, `cache`, `events`, `commands`, `collectors`, `supervisor` and `sdk`

```ts
import { createClient } from "@neontechspace/fluxerly"

export function createQuietClient(token: string) {
    return createClient({
        token,
        logging: {
            level: "warn",
            categories: { lifecycle: "info", rest: "debug" },
        },
    })
}
```

| Level | What appears |
| --- | --- |
| `fatal` | Only Fatal records. Failed handlers, failed hooks and cleanup failures are Error records, so this level hides them |
| `error` | Application errors, failed hooks, connections that cannot continue and cleanup failures |
| `warn` | Lost connections, freezes of two seconds or more, session resets, rate-limit waits of one second or more, rejected requests and responses, skipped malformed gateway events and dropped events |
| `info` | Startup, shard readiness and shutdown with its duration |
| `debug` | Every REST request with its route template, status and duration, retries, gateway dispatch summaries, rejected and unmatched commands |
| `trace` | Heartbeats and every gateway opcode |

The `silent` level turns a category or the whole client off, including application errors that have no `onError` hook and unsafe payload records

To change levels while the bot runs, for example to investigate a problem without a restart, pass new `level` and `categories` settings to `client.logging.configure`. Omitted `level` and `categories` return to their defaults. A `debug` setting there replaces the current Debug categories, as described in [Turn on debug output without changing code](/docs/logging/#turn-on-debug-output-without-changing-code), and an omitted one keeps them. The other `logging` settings stay as the client was created

```ts
import type { Client } from "@neontechspace/fluxerly"

export function traceRequests(client: Client) {
    client.logging.configure({ level: "warn", categories: { rest: "debug" } })
}
```

## Turn on debug output without changing code

Set the `FLUXERLY_DEBUG` environment variable before starting the bot. The value `1` enables Debug records for every category, while a comma-separated list such as `gateway,rest` enables only those. The variable is read when the client is created

```text
FLUXERLY_DEBUG=rest,ratelimit node bot.js
```

The `debug` option does the same from code, with `true` or a list of categories. Debug settings only lower a threshold, so `level: "silent"` with `FLUXERLY_DEBUG=rest` still prints REST Debug records

To change Debug output while the bot runs, pass `debug` to `client.logging.configure`. It replaces the categories chosen at creation, including those from `FLUXERLY_DEBUG`, and `debug: false` turns them all off

```ts
import type { Client } from "@neontechspace/fluxerly"

export function stopDebugOutput(client: Client) {
    client.logging.configure({ debug: false })
}
```

## Handle failures in one place

Pass `onError` to receive every failure that has no returned result: Handler and command failures, [collector](/docs/glossary/#collector) callbacks and filters, cleanup progress callbacks, subscriptions closed by a full queue with `overflow: "stop"`, message cache callbacks and failed state observers. The report holds the original error and the IDs of the message involved. The SDK adds no message content itself, but an error from the bot's own code can contain some. With a hook in place the SDK keeps those failures at Debug instead of printing them again

```ts
import { runBot } from "@neontechspace/fluxerly"

export function runReportedBot(token: string | undefined, report: (text: string) => void) {
    return runBot({
        token,
        onError: (failure) => report(failure.describe()),
        events: {
            messageCreate: ({ message, reply }) => {
                if (message.content !== "!ping") return undefined
                return reply("Pong!")
            },
        },
    })
}
```

A subscription's own `onError` takes precedence for that subscription. Pass `{ color: "auto" }` to `failure.describe()` for ANSI styling, icons and gutter rails only when standard error is a terminal and color is not disabled by `NO_COLOR`, `FORCE_COLOR=0` or `TERM=dumb`, or `{ color: true }` to force styling. The [reliability guide](/docs/reliability/#report-failures-that-have-no-result) explains which failures produce reports

<details>
<summary>How reports are delivered</summary>

A failure only queues its report, so a slow hook never holds up event handlers. Reports are delivered one at a time in order. Up to 256 wait while the hook is busy, and later ones are logged instead and counted in `diagnostics().counters.reportsDropped`

A hook that throws or rejects is logged together with the original failure and is not retried. Shutdown does not wait for a hook that never finishes, and logs the reports it had not delivered with a note. The record's `fields.reportOutcome` names why a report was logged instead of delivered: `queueFull`, `interrupted`, `clientClosed` or `subscriptionClosed`

</details>

## Send records to an existing logger

The `sink` option replaces the console output. It receives frozen `LogRecord` objects with a stable `code`, a readable `message`, optional top-level `hint` and monotonic per-client `requestId` (correlating one REST request across attempts, retries, rate limits and payloads), and optional facts such as `shardId`, `route`, `event`, `command`, `status`, `closeCode`, `delayMs`, `durationMs` and `error`. When an Effect failure has more than one reason, such as a task whose cleanup also failed, `otherErrors` lists the rest. Other facts are in `fields`, such as `next` on `lifecycle.retry` and `lifecycle.connectionLost` records, which is `resume` when the next attempt resumes the session and `identify` when it starts a new one

Each `ErrorInfo` on `record.error` and `record.otherErrors` carries `origin`, `name`, `message`, optional `code`, `hint`, `retryable`, `retryAfterMs`, masked `validationErrors` (`path`, `providerCode`, `explanation`, capped at 32 items), `details`, `stack`, `cause` and `errors`. These structured fields are preserved in JSON logs, custom sinks, Effect log annotations and supervised child pretty logs, so log pipelines and coding agents can match on `code`, `hint`, `requestId` and `ErrorInfo` fields rather than parsing log prose, because message wording can change between releases

Many loggers have one method per level that takes an object of fields and a message

```ts
import { createClient, type LogRecord } from "@neontechspace/fluxerly"

/** A logger with one method per level, each taking fields and a message */
interface LevelLogger {
    trace(fields: object, message: string): void
    debug(fields: object, message: string): void
    info(fields: object, message: string): void
    warn(fields: object, message: string): void
    error(fields: object, message: string): void
    fatal(fields: object, message: string): void
}

export function createLevelLoggerClient(token: string, logger: LevelLogger) {
    return createClient({
        token,
        logging: {
            sink: (record: LogRecord) => {
                const { level, message, ...fields } = record
                logger[level](fields, message)
            },
        },
    })
}
```

Other loggers take one entry with the level inside it. This sink passes the whole record and maps `fatal` to `error` for loggers without a fatal level

```ts
import { createClient } from "@neontechspace/fluxerly"

/** A logger with one log method that reads the level from the entry */
interface EntryLogger {
    log(entry: { level: string; message: string; [key: string]: unknown }): void
}

export function createEntryLoggerClient(token: string, logger: EntryLogger) {
    return createClient({
        token,
        logging: {
            sink: (record) => logger.log({ ...record, level: record.level === "fatal" ? "error" : record.level }),
        },
    })
}
```

A sink runs synchronously and its return value is ignored. A sink that throws or returns a rejected Promise is counted in `diagnostics().counters.sinkFailures` and reported once on standard error, and SDK work continues. Pass an array to use several sinks

## Collapse repeated errors

Identical Warn, Error and Fatal records within one minute are printed once. Records about different shards, subscriptions, routes or commands are not identical, so each one's first occurrence is printed. The next identical record after the window says how many were hidden, as in `(repeated 12× since last shown)`, and shutdown prints any remainder

A sink finds that count in `fields.repeated`. Change the window with `dedupe: { windowMs: 10_000 }` or turn collapsing off with `dedupe: false`. Counters in `diagnostics().counters` still include every occurrence

## Count what happened

The `client.diagnostics().counters` object keeps running totals since the client was created: Handler and hook failures, dropped events by reason and by event name, rejected gateway messages, unknown dispatches and opcodes, REST retries, rate-limit waits, reconnects, resumes, sink failures, cleanup failures and command rejections

The `eventsDroppedByEvent` object counts the same drops by event name, such as `messageCreate`, so a bot can see which handler loses events. Drops that have no known event name appear only in the reason totals of `eventsDropped`, so the per-event sum can be lower

```ts
import type { Client } from "@neontechspace/fluxerly"

export function healthSnapshot(client: Client) {
    const { counters, state } = client.diagnostics()
    return {
        state,
        reconnects: counters.reconnects,
        droppedEvents: Object.values(counters.eventsDropped).reduce((total, count) => total + count, 0),
        handlerFailures: counters.handlerFailures,
    }
}
```

## Read what happened before a crash

A bot started with `runBot` keeps its last 200 log records in memory. When it fails, or when an error reaches the process that nothing caught, it writes the error and those records to a file in `.fluxerly/crashes` in the project folder. The `lifecycle.crashSaved` record names the file. One command reads the newest one:

```command
{"kind":"exec","command":"fluxerly triage --log-only"}
```

The file holds what the log shows, plus Info and higher records that the level hides, with the same masking and never with unsafe payload records. Values of environment variables named like a secret are masked too. The bot's own error messages stay readable, so check the file before sharing it. The newest five files stay, and a `.gitignore` inside `.fluxerly` keeps them out of version control. A process that goes on after uncaught errors writes at most one a minute

Some ends leave no file: A killed process, memory running out, a computer that loses power, a missing token, and a working folder without a `package.json`. A container that is replaced after the crash takes its files with it, so keep reading its log there

| Bot | Crash file |
| --- | --- |
| `runBot` and supervised children | Written, unless `logging.crashFile` is `false`. `runBot` with `reportFailure: false` writes one only for uncaught errors, and only when it is `true` |
| `createClient` | Written for uncaught errors while the client runs, only when `logging.crashFile` is `true` |
| Tests, simulations and the Playground | Never written |

```ts
import { runBot } from "@neontechspace/fluxerly"

export function runWithoutCrashFiles(token: string | undefined) {
    return runBot({ token, logging: { crashFile: false } })
}
```

## Notice when the bot freezes

JavaScript runs one thing at a time, so a long loop or a file, compression or database call that waits stops everything else in the process: Events, replies and the heartbeats that keep the connection open. After two seconds or more of that, the client logs `lifecycle.eventLoopBlocked` with the time in `durationMs` and the CPU time the process used meanwhile in `fields.cpuMs`. Further freezes within a minute stay quiet unless one lasts twice as long

| CPU time | What happened | What helps |
| --- | --- | --- |
| Close to `durationMs` | The process was computing, as in a long loop or with a large JSON text | Split the work, or move it to a worker thread |
| Close to zero | The process waited, as for a file, another program or a database, or it was paused | The asynchronous form of the call. Without such a call, a look at the computer or container |

When a connection drops within a minute after a freeze, its `lifecycle.connectionLost` record carries the length in `fields.blockedMs`. Look at the freeze first then, because the network may be fine

## Debug payloads safely

The setting `unsafe: { payloads: true }` adds Trace records with gateway and REST payload bodies, for all categories or the listed ones. Payloads can contain private message content, so the client prints a Warn banner once, at startup or before the first payload record, even when the level hides warnings

A category set to `silent` prints no payloads, and a received REST body shows at most its first 64 KiB. Received bodies are printed only for accepted responses. A rejected request's Fluxer code and message are in its error. Masking still applies: Values under keys ending in `token`, `secret`, `password`, `passwd`, `secretAccessKey`, `privateKey` or API key, written as `api_key`, `apiKey` or `X-API-Key`, Authorization and Cookie values, client secrets, the signed upload URL of an attachment upload plan, the user name and password in a URL such as `https://user:password@host/path`, and invite codes in invites, invite audit entries, vanity URL fields and invite links, including in truncated JSON text. Leave it off in production

```ts
import { createClient } from "@neontechspace/fluxerly"

export function createPayloadDebugClient(token: string) {
    return createClient({ token, logging: { unsafe: { payloads: true, categories: ["gateway"] } } })
}
```

## Use the Effect logger in native programs

A native client, created from the [Effect](/docs/glossary/#effect) entry point `@neontechspace/fluxerly/effect`, sends records through the running program's Effect logger with `Effect.logWithLevel`. Each record carries `fluxerly.*` annotations such as `fluxerly.code`, `fluxerly.category`, `fluxerly.hint`, `fluxerly.requestId` and `fluxerly.shardId`, so any Effect logger, span and tracer applies. Records with errors also carry a `Cause` with recognized credentials masked, as in printed records

A record with an SDK error also carries `fluxerly.error.code`, `fluxerly.error.hint`, `fluxerly.error.retryable`, `fluxerly.error.retryAfterMs`, JSON-encoded `fluxerly.error.validationErrors` when Fluxer reports field errors, and one `fluxerly.error.<detail>` annotation per safe detail, such as `fluxerly.error.status`. Each error in its cause chain adds the same annotations with one more `cause.` in the prefix, such as `fluxerly.error.cause.code`, `fluxerly.error.cause.hint` and `fluxerly.error.cause.<detail>`, and any additional `otherErrors` entries appear under `fluxerly.otherErrors.<index>.*`

Native clients accept the same `logging` settings. A `sink` or an explicit `format` replaces the Effect logger with SDK output

```ts
import { Effect, Logger } from "effect"
import { createClient } from "@neontechspace/fluxerly/effect"

export function runNativeBot(token: string, signal: AbortSignal) {
    const program = Effect.scoped(
        Effect.gen(function* () {
            const client = yield* createClient({ token, logging: { categories: { rest: "debug" } } })
            yield* client.run()
        }).pipe(Effect.withLogger(Logger.consoleJson), Effect.annotateLogs("bot", "gateway")),
    )
    return Effect.runPromise(program, { signal })
}
```

Debug and Trace records chosen by the SDK settings bypass the Effect minimum log level, while Info and higher records still respect it

## Export metrics and traces with OpenTelemetry

Both client APIs accept an `observe` function. Each `Observation` has a `type` that identifies the work it measures. Observations exclude tokens, payloads and message content

A message send can receive HTTP 200 with a body the SDK cannot decode. The `rest` observation records the HTTP attempt as 200, while `restOperation` reports `unknown` because the message may have been posted. Check the channel before sending again

Each automatic retry adds another `rest` observation. The SDK reports one `restOperation` after all attempts, with outcome `success`, `rejected`, `unknown`, `notDispatched`, `cancelled` or `timeout`. Cancellation and timeout can also leave a write applied

The `createMetricsObserver` helper from `@neontechspace/fluxerly/otel` counts HTTP attempts in `fluxerly_rest_requests_total` and final results in `fluxerly_rest_operations_total`. Final results use only the method, route template and outcome as labels. Caller-defined paths share the label `/:custom`

The `fluxerly_gateway_outage_ms` histogram measures time offline across all reconnection attempts until a shard resumes its session (`resume`) or starts a replacement (`newSession`). The first connection adds no outage. Only a successful resume increments `fluxerly_gateway_resumes_total`

A command router emits one handler observation per message, including event and command middleware in its duration. A matched command supplies its canonical name in `command`, even when a guard denies it or middleware stops it. A reported failure gives `outcome: "failure"` even if middleware recovers, interruption gives `"cancelled"`, and other completions give `"success"`. Messages with no command match still produce an observation without `command`

The meter from `metrics.getMeter("bot")` in `@opentelemetry/api` fits this `Meter` interface

```ts
import { runBot, type Observation } from "@neontechspace/fluxerly"

type Attributes = Record<string, string | number>

/** The parts of an OpenTelemetry Meter this bot uses */
interface Meter {
    createHistogram(name: string, options?: { unit?: string }): {
        record(value: number, attributes?: Attributes): void
    }
    createCounter(name: string): { add(value: number, attributes?: Attributes): void }
}

export function meterObserver(meter: Meter) {
    const requests = meter.createHistogram("bot.rest.duration", { unit: "ms" })
    const operations = meter.createCounter("bot.rest.operations")
    const handlers = meter.createHistogram("bot.handler.duration", { unit: "ms" })
    const reconnects = meter.createCounter("bot.gateway.reconnects")
    return (observation: Observation) => {
        if (observation.type === "rest")
            requests.record(observation.durationMs, {
                method: observation.method,
                route: observation.route,
                status: observation.status ?? "none",
            })
        else if (observation.type === "restOperation")
            operations.add(1, {
                method: observation.method,
                route: observation.route,
                outcome: observation.outcome,
            })
        else if (observation.type === "handler")
            handlers.record(observation.durationMs, {
                event: observation.event,
                ...(observation.command === undefined ? {} : { command: observation.command }),
                outcome: observation.outcome,
            })
        else if (observation.type === "reconnect") reconnects.add(1, { shard: observation.shardId })
    }
}

export function runObservedBot(token: string | undefined, meter: Meter) {
    return runBot({ token, observe: meterObserver(meter), events: {} })
}
```

The SDK calls `observe` while it finishes the measured work, so the function should only record values and leave sending them to the exporter. An `observe` function that throws does not change what the bot does, and each throw is counted in `diagnostics().counters.sinkFailures`

In a native program, the SDK also opens spans named `fluxerly.gateway.connect`, `fluxerly.rest.request`, `fluxerly.event.handle` and `fluxerly.command.execute`, and updates the metrics `fluxerly_rest_duration_ms`, `fluxerly_ratelimit_wait_ms`, `fluxerly_gateway_reconnects_total`, `fluxerly_events_dropped_total` and `fluxerly_handler_failures_total`. The dropped-events metric carries the attribute `reason` and, where the event name is known, `event`

A command span covers its middleware, guards, argument conversion, cooldown and execution. Command failure metrics use the canonical command name

Without a metric exporter, metrics stay in memory. Provide the Layer from `@effect/opentelemetry`, the Effect value that supplies the exporter, to the native program to export them

```ts
import { Effect, type Layer } from "effect"
import { runBot } from "@neontechspace/fluxerly/effect"

/** Pass the tracing Layer built with @effect/opentelemetry, such as its NodeSdk layer */
export function runTracedBot(token: string | undefined, telemetry: Layer.Layer<never>) {
    return runBot({ token, processSignals: true, events: {} }).pipe(Effect.provide(telemetry))
}
```

Use [`client.diagnostics()`](/docs/api/js-ts/client/#diagnostics) for a current snapshot of connection state, request counts and cache accounting, and the [troubleshooting guide](/docs/troubleshooting/) to match common log lines with fixes
