---
"@neontechspace/fluxerly": patch
---

Fix SDK runtime bugs, timer and listener leaks, redundant REST reads, error hints and CLI diagnostics:

- Keep `InstanceResolver.resolve` retries interruptible with one shared strict `Retry-After` parser, and use logical capped timers, Effect `Clock` propagation and distinct timeout-versus-abort handling in attachment downloads
- Fix gateway frame validation paths for invalid dispatch sequences and duplicate `READY` frames, free `PresenceOwner` community quota on clear while keeping bounded resume-clear tombstones, and switch the rate-limit alias cache to true LRU with expired-first sweeps and `stream_key` major-parameter extraction
- Abort supervisor child signals on protocol failure, detach `forwardLines` drain listeners on close and keep child error listeners attached
- Hoist member-search `ManageGuild` checks per traversal, parallelize independent permission fetches, attribute `WebhookClient.fetchMessage` routes statically, remove unresolved `retryAfterMs` and `0 ms` placeholders from error hints, and harden `fluxerly doctor` `.gitignore` and JSONC parsing
