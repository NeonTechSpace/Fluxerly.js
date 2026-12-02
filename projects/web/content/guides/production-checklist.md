---
title: Production checklist
navTitle: Production checklist
description: Check a bot before it runs unattended, with the guide section that explains each item
---

## Before the first start

- Run Node.js 26.13 or newer
- Read the token from `process.env.FLUXER_BOT_TOKEN`, never from a source file or an image

Explained in: [Runtime requirements](/docs/support-and-compatibility/#runtime-and-upgrade-requirements) · [Preparing the bot](/docs/deploying/#prepare-the-bot)

## Failures

- Return or check every [Result](/docs/glossary/#result), the success or failure each request gives, so a failed send is reported instead of lost
- Send failures somewhere someone reads, with an `onError` hook or a log sink
- Do not resend a write whose outcome is unknown
- Leave rate limits to the SDK, which waits for HTTP 429 on its own

Explained in: [Returning the Result](/docs/reliability/#return-the-replys-result) · [Failures in one place](/docs/logging/#handle-failures-in-one-place) · [An existing logger](/docs/logging/#send-records-to-an-existing-logger) · [Sending once](/docs/reliability/#send-once-when-the-outcome-is-uncertain) · [Retry rules](/docs/reliability/#limits-and-retry-rules)

## Running unattended

- Turn on only the caches the bot reads, size them for its communities, and use `getOrFetch` or `roles.getAllOrFetch` on hot lookups so concurrent cache misses share one REST request
- Give the process manager a stop timeout of about 30 seconds, and set `shutdownDrainMs` on `FluxerClient.layer` or `FluxerClient.layerConfig` in Effect apps
- Restart after a crash with a delay, set `watchdogMs` on multi-process supervisors and set `hungHandlerMs` on handlers that do slow I/O
- Add a session store and an optional `cache.snapshotStore` so a quick restart resumes missed events with warm caches
- Coordinate REST rate limits with `rest.rateLimitCoordinator` (such as `createRateLimitCoordinatorServer` and `createHttpRateLimitCoordinator`) whenever multiple hosts share one bot token
- Consider `gateway: { compress: "zstd-stream" }` on high-traffic shards to shrink gateway bandwidth
- Watch the connection, event queue depth (`queuedEvents` and `queuedBytes` in `client.diagnostics().events`) and each critical event subscription, which `runBot` already does

Explained in: [Cache settings](/docs/configuration/#cache) · [Shutdown](/docs/deploying/#what-happens-on-shutdown) · [Restart policy](/docs/deploying/#restart-policy) · [Sharding and supervision](/docs/sharding/#resume-after-a-restart) · [Watching the connection](/docs/application-supervision/#watch-the-connection-and-subscription)

## Before each deploy

- Run offline setup checks with [`fluxerly doctor --strict`](/docs/cli/#check-setup-offline-with-doctor)
- Run an opt-in read-only credential and shard check with [`fluxerly verify`](/docs/cli/#verify-credentials-on-demand-with-verify) when changing tokens, instances or shard counts
- Run offline tests, as in [writing a first test](/docs/testing/#write-a-first-test), or rehearse interactive flows with [`fluxerly simulate`](/docs/cli/#simulate-a-bot-offline-with-simulate)
