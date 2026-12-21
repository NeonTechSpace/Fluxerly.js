---
title: Production checklist
navTitle: Production checklist
description: Verify runtime, failure handling, caching, shutdown budgets, sharding and release checks before running a Fluxer bot unattended
---

Run through this checklist before leaving a Fluxer bot unattended under PM2, systemd, Docker or a multi-process supervisor. Each item pairs a concrete production check with the guide that explains how to configure it. For a visual tour of uptime, draining and supervision, see the [production operations feature overview](/production/)

## Before the first start

- **Runtime and module format:** Run a [supported Node.js LTS release](/docs/support-and-compatibility/#runtime-and-upgrade-requirements) with `"type": "module"` in `package.json`. The SDK is ESM-only and checks the Node.js version at import time
- **Token handling:** Read the token from `process.env.FLUXER_BOT_TOKEN`, never from a source file, log message or container image. Pass the raw token without a `Bot ` or `Bearer ` prefix, keep `.env` in `.gitignore` and `.dockerignore`, and restrict local secret files with `chmod 600 .env`
- **Target instance:** Confirm bots running on a [self-hosted Fluxer instance](/docs/self-hosted/) pass `instance: { url }` consistently to `runBot`, `createClient`, `createWebhookClient`, `oauth.create`, `supervisor.create` and supervised children, and keep `allowInsecure: true` strictly out of production
- **Startup health check budget:** Allow at least 55 seconds on a single shard before a process manager marks startup failed (30 seconds `connection.startupTimeoutMs` plus 25 seconds for Fluxer's initial Identify session start), plus 1 second for each additional local shard
- **Minimal bot permissions:** Invite the bot with only the permissions its commands and moderation flows actually require, verifying the installation link offline with [`fluxerly invite`](/docs/cli/#build-an-installation-url-with-invite)

Explained in: [Runtime requirements](/docs/support-and-compatibility/#runtime-and-upgrade-requirements) · [Preparing the bot](/docs/deploying/#prepare-the-bot) · [Self-hosted Fluxer](/docs/self-hosted/)

## Failures

- **Check or return every Result:** Return, inspect with `isErr()` or unwrap with `orThrow` on every [`Result`](/docs/glossary/#result) so a failed send, edit or moderation request reports instead of disappearing silently
- **Centralize failure reporting:** Route uncaught handler, command and callback errors to `onError` or a structured log collector (`logging: { format: "json" }`). Format alerts with `report.describe()` or `describeError(error)` so recognized tokens, cookies and signed attachment URLs stay masked
- **Guard uncertain writes:** Inspect `errors.outcome(error)` and `errors.isRetryable(error)` before retrying writes. Only `"notDispatched"` proves nothing reached Fluxer, whereas `"unknown"` means the write may have succeeded and remote state must be checked before resending
- **Leave rate limits to the SDK:** Rely on the SDK's automatic HTTP 429 waiting and bucket tracking rather than wrapping requests in blind retry loops. For `Blob`, `File` or stream uploads that fail with `ratelimit.notResent`, rebuild the stream when `details.streamUsed` is true
- **Watch structured diagnostics:** Export queue depth, rate-limit holds and drop counts from `client.diagnostics()` so backlog spikes alert before users notice silent drops:

```ts
import type { Client } from "@neontechspace/fluxerly"

export function readBotHealth(client: Client) {
    const snapshot = client.diagnostics()
    return {
        state: snapshot.state,
        queuedEvents: snapshot.events.queuedEvents,
        queuedBytes: snapshot.events.queuedBytes,
        queuedRequests: snapshot.rest.queuedRequests,
        rateLimitHold: snapshot.rest.rateLimitHold,
        overflowDrops: snapshot.counters.eventsDropped.overflow,
        restBusy: snapshot.counters.restBusy,
        handlerFailures: snapshot.counters.handlerFailures,
    }
}
```

Explained in: [Returning the Result](/docs/reliability/#return-the-replys-result) · [Failures in one place](/docs/logging/#handle-failures-in-one-place) · [An existing logger](/docs/logging/#send-records-to-an-existing-logger) · [Sending once](/docs/reliability/#send-once-when-the-outcome-is-uncertain) · [Retry rules](/docs/reliability/#limits-and-retry-rules)

## Running unattended

- **Bound opt-in caches:** Turn on only the `cache` categories the bot reads (`guilds`, `channels`, `roles`, `members`, `messages`, `voiceStates`), cap each with `maxEntries` and `maxAgeMs`, and use `getOrFetch` or `roles.getAllOrFetch` on hot lookups so concurrent misses share one REST request
- **Trim unused gateway traffic:** Enable `gateway: { ignoredEvents: "auto" }` after registering all handlers before connecting, and evaluate `gateway: { compress: "zstd-stream" }` on high-traffic shards to shrink gateway bandwidth
- **Match stop timeouts to shutdown drain:** Give the process manager at least a 30-second stop timeout (`kill_timeout: 30000` in PM2, `TimeoutStopSec=30` in systemd, `--stop-timeout 30` with `--init` in Docker) so the 5-second handler drain, 5-second gateway close and 5-second session saves complete before force-kill. In Effect apps, pass `shutdownDrainMs` on [`FluxerClient.layer`](/docs/api/effect/fluxerclient/) or `FluxerClient.layerConfig` and enable `processSignals: true` when not running under `NodeRuntime.runMain`
- **Detect stuck handlers and stalled children:** Restart after crashes with exponential backoff, set `hungHandlerMs` on handlers that call external services so `events.handlerHung` flags stalled callbacks, and set `watchdogMs` on multi-process supervisors
- **Persist sessions and cache snapshots outside the image:** Mount a persistent volume for `fileSessionStore` and optional `cache.snapshotStore` (`createFileCacheSnapshotStore`) so fast restarts resume missed events with warm caches
- **Coordinate multi-host rate limits and Identify:** Share a `rest.rateLimitCoordinator` (`createRateLimitCoordinatorServer` and `createHttpRateLimitCoordinator`) and a `sharding.identify` coordinator whenever several processes or hosts share one bot token, because local buckets stay process-local otherwise
- **Supervise critical subscriptions:** Watch both the gateway connection and critical event subscriptions, which `runBot` handles automatically while `createClient` apps supervise directly

Explained in: [Cache settings](/docs/configuration/#cache) · [Shutdown](/docs/deploying/#what-happens-on-shutdown) · [Restart policy](/docs/deploying/#restart-policy) · [Sharding and supervision](/docs/sharding/#resume-after-a-restart) · [Watching the connection](/docs/application-supervision/#watch-the-connection-and-subscription)

## Before each deploy

- **Run offline setup checks:** Gate CI with [`fluxerly doctor --strict`](/docs/cli/#check-setup-offline-with-doctor) to catch Node.js, ESM, TypeScript 7, `@types/node`, Effect peer range, `.gitignore`, `.env` permission and deep-import regressions
- **Run deterministic offline tests:** Execute `node --test --test-timeout=30000 --test-force-exit` against `createTestBot` and `createTestWorld`, verifying command replies, missing-permission rejections, rate-limit handling and clean teardown without touching live Fluxer
- **Rehearse high-risk flows locally:** Exercise new moderation commands, role checks and injected faults (`:fault 429`, `:fault 403`) interactively with [`fluxerly simulate`](/docs/cli/#simulate-a-bot-offline-with-simulate) before promoting a release
- **Verify credentials and shard plans on demand:** Run [`fluxerly verify`](/docs/cli/#verify-credentials-on-demand-with-verify) (with `--instance <url>` for self-hosted deployments) when rotating tokens, changing instances or adjusting shard totals to confirm identity and recommended shards in one read-only pass
- **Confirm clean shutdown logs in staging:** Send SIGTERM or Ctrl+C to a staging instance and confirm logs show `lifecycle.draining`, `lifecycle.drained` and `lifecycle.shutdownComplete` within the stop timeout without `lifecycle.drainTimedOut`

Explained in: [CLI tools](/docs/cli/) · [Writing a first test](/docs/testing/#write-a-first-test) · [Effect application testing](/docs/effect-application-testing/) · [Troubleshooting](/docs/troubleshooting/)
