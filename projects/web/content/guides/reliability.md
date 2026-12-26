---
title: Make bot operations reliable
navTitle: Reliability
description: Report failures, retry only when it is safe, set deadlines and handle uncertain writes
---

Most bots need little code for reliability. The SDK reconnects on its own, keeps running when a handler fails and reports callback failures with their full cause. A handler only has to return the Result of its reply, and retry only when the SDK confirms that retrying is safe

## Return the reply's Result

The default API returns expected failures, such as a missing permission or a network error, in a [`Result`](/docs/glossary/#result) instead of throwing. A handler that returns that Result hands a failure to the SDK

The SDK holds a `rest.rejected` Warn for an HTTP 401 or 403 rejection for up to one second. If the handler returns that same failure while the Warn is held and no `onError` hook is configured for it, only the handler's failure record appears. See [rejection logging](/docs/logging/#read-the-default-output)

```ts playground
import { setTimeout as wait } from "node:timers/promises"
import { errors, runBot } from "@neontechspace/fluxerly"

await runBot({
    token: process.env.FLUXER_BOT_TOKEN,
    events: {
        messageCreate: async ({ message, reply, signal }) => {
            if (message.content !== "!ping") return undefined
            const first = await reply("Pong!")
            if (first.isOk() || !errors.isRetryable(first.error)) return first
            // The signal ends the wait when the bot stops
            await wait(errors.retryAfterMs(first.error) ?? 1_000, undefined, { signal })
            return reply("Pong!")
        },
    },
})
```

A failed reply is sent again only when `errors.isRetryable` confirms that the first attempt did not post a message, so the bot never answers twice. Any remaining failure is returned, and the SDK reports it to `onError` or logs it at Error with its message and suggested fix

Either return a failed Result or handle it in the handler, not both. A handler that logs a failure and then returns it reports the same failure twice

The bot itself follows the same rule. When a failure stops it, such as a rejected token, `runBot` logs that failure once and sets `process.exitCode` to 1, so the top-level code needs no error handling

## Report failures that have no Result

Some failures have no caller to return to: A throwing event handler or one that returns an Err, a failed command, a failing [collector](/docs/glossary/#collector) callback or filter, a message cache callback that throws or a subscription closed by a full queue with `overflow: "stop"`

The SDK sends each of them to the client's `onError` option with the original error and the IDs of the message involved. The SDK adds no message content itself, though application errors can still contain some. Without a hook it logs them at Error with the full message, stack and cause chain

```ts
import { createClient, type FailureReport } from "@neontechspace/fluxerly"

export function createReportedClient(token: string, track: (report: FailureReport) => Promise<void>) {
    return createClient({ token, onError: (report) => track(report) })
}
```

The `report.describe()` method returns readable plain text for an error tracker or a chat alert, and `report.describe({ color: "auto" })` adds terminal styling, icons and gutter rails only when standard error is an interactive terminal and color is not disabled by `NO_COLOR`, `FORCE_COLOR=0` or `TERM=dumb`. A failing hook is logged together with the original failure and never retried

<details>
<summary>How reports are queued</summary>

Reports reach the hook one at a time in order. Up to 256 wait while the hook is busy.
Later reports are logged instead and counted in `diagnostics().counters.reportsDropped`, so none disappear silently.
Shutdown does not wait for a hook that never finishes

</details>

## Read an SDK error

Every SDK error extends `FluxerlyError` with a stable `code`, an optional fix `hint`, safe `details` and a standard `cause`:

- Readable text: The `describeError(error)` function prints the code, hint, safe details, retry guidance, Fluxer field validation issues and cause chain. Pass `{ color: "auto" }` to style output only when standard error is an interactive terminal and color is not disabled by `NO_COLOR`, `FORCE_COLOR=0` or `TERM=dumb`
- Safe retries: The `errors.isRetryable(error)` function says whether repeating the same call is safe. For an Effect `Cause` it is true only when the `Cause` has at least one reason and every reason is a retryable failure, so a defect, an interruption or an empty `Cause` gives false
- Required wait: The `errors.retryAfterMs(error)` function returns the wait in milliseconds that Fluxer or the SDK requires before a retry, or `undefined` when the error carries none. For a `Cause` it returns the longest wait among its failures
- Fluxer's reason: The `errors.apiCode(error)` function returns Fluxer's error code name, such as `"missingPermissions"`, or `undefined`. When Fluxer rejects individual fields, `error.apiError?.validationErrors` lists each `{ path, providerCode, explanation }` entry
- Request reach: The `errors.outcome(error)` function returns `"notDispatched"`, `"rejected"` or `"unknown"`, or `undefined` when the SDK cannot establish it, such as for cancellation. Only `"notDispatched"` shows that a write was not sent, so treat any other value, including `undefined`, as a write that may have applied and check remote state before repeating it
- Missing resource: The `errors.isNotFound(error, "member")` function is true for an HTTP 404, and with a resource name (including `"ban"` for `UNKNOWN_BAN`) only when Fluxer named that resource as the missing one. A 404 does not prove that a resource is gone. Fluxer also answers `UNKNOWN_CHANNEL` for a channel the bot cannot view and `UNKNOWN_MESSAGE` for a message it cannot read without `ReadMessageHistory`, so keep stored settings until someone confirms the deletion. The same `UNKNOWN_CHANNEL` answers message and reaction requests in a thread from a bot that is no longer in the community, while other requests from such a bot get a 403 `missingPermissions`
- Missing permissions: For `"missingPermissions"`, `error.details.requiredPermissions` lists the permissions that can cause this answer for the failed operation, such as `SendMessages`, when the SDK knows them
- Branching: The `errors.match(error, handlers)` function calls the handler named by the error's `_tag`

An unexpected SDK or cleanup failure is not an Err. It rejects the Promise with `SdkDefect`, whose `reasons` list every failure and whose `cause` is the first defect, or the first failure when there is no defect. In the example above, `await runBot(...)` lets it end the process with Node.js's error output and a failing exit code. An application with its own top-level `try`/`catch` can alert, restart or print `describeError(error)` there instead

## Set a request deadline and allow cancellation

Every request has a 30-second deadline by default. For REST calls, the client option `rest.defaultTimeoutMs` changes that default, while gateway count and member-chunk requests keep their own 30-second default. Pass `timeoutMs` to set the deadline of one call, and a `signal` to stop waiting when the caller cancels. Create an `AbortController` for that task and pass its `signal` to this helper

```ts
import type { Client, MessageReference } from "@neontechspace/fluxerly"

export async function fetchUntilCancelled(
    client: Client,
    message: MessageReference,
    signal: AbortSignal,
) {
    return await client.messages.fetch(message, {
        signal,
        timeoutMs: 5_000,
    })
}
```

Aborting the signal produces `CancelledError`, and the five-second deadline also stops the request. Both wait for SDK cleanup before the Result arrives. A provider can still complete work it already received, so keep the controller with the operation that owns the user request

Handlers in `runBot` receive a `signal` that is aborted when the bot stops. The bound `reply` already uses it

## Send once when the outcome is uncertain

A lost response, timeout or cancellation after a message was sent can leave it posted. Such a failure is an [uncertain write](/docs/glossary/#uncertain-write), and `errors.isRetryable` returns false for it. Do not send again just because the result is uncertain. Supply an application operation ID as the message nonce, and reconcile through an application workflow before deciding what to do next

```ts
import type { Client } from "@neontechspace/fluxerly"

export async function sendOnceAndDiagnose(
    client: Client,
    channelId: string,
    content: string,
    operationId: string,
) {
    const sent = await client.messages.send(
        channelId,
        { content, nonce: operationId },
        { timeoutMs: 5_000 },
    )

    const diagnostics = client.diagnostics()
    console.info("Fluxerly client capacity", {
        state: diagnostics.state,
        activeRequests: diagnostics.rest.activeRequests,
        queuedRequests: diagnostics.rest.queuedRequests,
        retainedMessages: diagnostics.caches.messages.retainedEntries,
    })

    return sent
}
```

A nonce has best-effort duplicate suppression for a limited window, not durable idempotency or exactly-once delivery

## Start, recover and stop the connection in one function

Without `runBot`, use `client.run` when one signal should control startup, recovery and shutdown. Pass a disconnected client with its handlers already registered and an `AbortSignal` controlled by the application

```ts
import type { Client } from "@neontechspace/fluxerly"

export async function runUntilStopped(client: Client, signal: AbortSignal) {
    return await client.run({ signal })
}
```

Once `run()` starts, it waits through connection startup and recovery. It finishes after a normal stop, permanent failure or cancellation, once SDK cleanup is done

The [`run`](/docs/api/js-ts/client/#run) method requires a disconnected client and closes it permanently once the accepted run ends. Alternatively, use `connect` for startup, `waitForClose` for later terminal failure and `shutdown` for final cleanup. Aborting `waitForClose` alone does not stop the client

## Limits and retry rules

The SDK applies these rules automatically

<details>
<summary>Automatic request retries</summary>

A GET request, or a call to `threads.fetchPostData`, that fails with a network error or HTTP 500, 502, 503 or 504 is retried at most twice. A connection lost while the response body arrives counts as a network error.
A write is sent again only after Fluxer confirms a rate limit with HTTP 429, so a write with an unknown outcome is never repeated automatically.
Each retry after a network error or HTTP 500, 502, 503 or 504 is counted in `diagnostics().counters.restRetries` and logged as `rest.retry` at Debug. A resend after HTTP 429 is counted in `rateLimitWaits` instead, as described under Rate limits

</details>

<details>
<summary>Rate limits</summary>

The SDK waits for [rate limits](/docs/glossary/#rate-limit) on its own when the request body can be sent again, and logs waits of one second or more at Warn. A webhook or inline upload with a Blob, File or stream attachment fails with reason `rateLimit` instead and logs `ratelimit.notResent` at Warn. If the upload read the stream, `errors.isRetryable` returns false. Send again with a new stream or with the file as bytes. If the upload never read the stream, as when a rate-limit pause outlasts the deadline before sending, `errors.isRetryable` returns true and the same stream can be used again. Waiting counts toward each operation's deadline. A wait that would pass the deadline, or leave less time than the fastest recent answer took, fails at once with `ratelimit.deadline`, including for an operation queued behind an earlier pause, and the error's `retryAfterMs` names the remaining wait

A global HTTP 429 pauses unrelated API routes on the same client, including when a valid global header accompanies an unreadable error body. Cancelling one queued operation does not clear the shared pause

An HTTP 429 that does not identify its limit also pauses every API request of the client for its wait. Such a response has no `X-RateLimit-Bucket` or `X-RateLimit-Scope` header and no JSON body with a boolean `global` member, as when a proxy in front of the API answers. Fluxer did not declare it global, so its records say `global: false` with `pause: "client"`, and other processes of a supervisor keep running. A limit Fluxer identifies as a route limit pauses only its bucket. An HTTP 429 with the code `RESOURCE_LOCKED` is not a limit. Another change holds the same item, such as one message or channel, so only that request waits and is sent again. When the `Retry-After` header and the body's `retry_after` disagree, the SDK waits for the longer one. After such a pause, one request goes first and the others wait for its answer. If that request meets another unidentified 429, the next pause doubles the wait it asks for, up to a minute, plus a little jitter, so a longer outage does not wake the whole queue every few seconds

A client that sent more than 60 requests in the minute before such a 429 also goes on more slowly afterwards, because the limit says neither its size nor when it would refuse again. It starts at three quarters of the requests it sent in that minute, gets a little faster every minute and is back at full speed after about 38 minutes. The first log record of the 429 names the pace it starts with. Another unidentified 429 starts this over from the new speed. Quiet bots and limits that Fluxer identifies never cause it

Fluxer refills route limits all the time, and the client follows what each answer reports. It keeps back one request for each answer that is still missing, so answers that arrive out of order do not lead to a 429. When a limit is used up, the client sends one request for each refill and does not wait for a slow or lost answer before the next one. A bot that shares its token with another process can still meet one, because neither process sees the other's requests until an answer arrives. A shared [`RateLimitCoordinator`](/docs/sharding/#coordinate-rest-rate-limits-across-hosts) counts the requests of all processes together

Server-provided bucket identifiers refine request grouping automatically, so bot code does not configure rate-limit groups. Matching limits share a wait, while independently limited resources stay separate. The first requests can still receive a 429 before the grouping is learned. The [client contract](/docs/api/js-ts/client/) explains scope metadata and retry boundaries

When rate limits hold queued requests for a second, the client logs one `ratelimit.queueHeld` record that says how many requests wait, why and for how long. A global limit or a client pause after an unidentified 429 is a Warn. The slower pace after such a pause is a Debug. Used-up route limits are a Debug that names the route with the most waiting requests, because they are part of ordinary pacing. Each reason is logged at most once a minute. The `diagnostics().rest.rateLimitHold` field shows the same summary at any moment, or null when no queued request waits for a rate limit

</details>

<details>
<summary>Request queue and capacity</summary>

By default, a client runs up to 4 API requests at a time per local shard, capped at 64 for the client, and lets 256 requests wait. An explicit `rest.concurrency` stays fixed instead of scaling with the shard count. A request that finds the queue full fails at once with reason `busy` and was never sent, so it is safe to retry later.
The `rest` client option changes these limits, as described in [configuration](/docs/configuration/#connection-and-requests)

</details>

<details>
<summary>Rejected gateway messages</summary>

Gateway receive protection is automatic. A message beyond the fixed receive ceiling, or invalid UTF-8, stops the connection rather than repeatedly reconnecting to the same rejected data. A known event that fails validation is skipped instead: The SDK logs `gateway.dispatchRejected` at Warn with the event type and failing field, clears cache entries it could have changed and keeps the session running

Set `gateway: { onMalformedDispatch: "terminate" }` to end the client instead. The [client contract](/docs/api/js-ts/client/) documents the ceiling and failure codes. Subscription queue limits apply separately and do not bound JSON parsing memory

</details>

<details>
<summary>Reconnects</summary>

After a lost connection the SDK resumes the session when Fluxer allows it and otherwise starts a new one, waiting a growing random delay between attempts.
When Fluxer rate-limits Identify (opcode 2) with a `RATE_LIMITED` dispatch carrying `retry_after` and closes the socket with code 4008, the SDK waits at least `retry_after` before re-identifying instead of counting it as a protocol failure.
The default recovery keeps retrying transient failures. A permanent failure, such as a rejected token, ends the run with a connection error.
The `connection.recovery` option changes the delays, as listed in [`ConnectionRecoveryOptions`](/docs/api/js-ts/options/#connectionrecoveryoptions)

</details>
