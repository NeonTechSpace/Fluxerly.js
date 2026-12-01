---
"@neontechspace/fluxerly": patch
---

Fix SDK runtime bugs, timer and listener leaks, redundant REST reads, error hints and CLI diagnostics:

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
