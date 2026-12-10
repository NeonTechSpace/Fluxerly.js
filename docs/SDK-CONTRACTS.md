# SDK contracts

This document defines implementation constraints that span SDK modules.
A rule that one module owns lives in that module's header comment, which links back to the section it implements.
Member signatures, defaults and caller-visible behavior belong in public source comments.
See [technology choices](/docs/TECHNOLOGY.md) for tooling and [the repository guide](/docs/REPOSITORY.md) for code and checks

## Public API model

- **Entry points and interfaces:** The [default](/projects/sdk/src/index.ts) and [Effect](/projects/sdk/src/effect.ts) entry points are barrels over one Effect implementation. Public signatures and member documentation live in the hand-written interfaces under [src/api/default/](/projects/sdk/src/api/default/) and [src/api/effect/](/projects/sdk/src/api/effect/), with paired members documented identically
- **Shared type naming and isolation:** A type that differs between the APIs keeps one name in both entry points, such as `Client` and `RequestOptions`, with no `Default` or `Native` prefix. Declare the default shape in a default API module without extending a type that only the Effect entry point exports, so its reference page does not link into the Effect API
- **Single operation table:** The [operation table](/projects/sdk/src/internal/binding/operations.ts) defines every client namespace member once, and the [default](/projects/sdk/src/internal/binding/default.ts) and [native](/projects/sdk/src/internal/binding/native.ts) binders adapt it by kind. A rename or signature change goes through the table and both interface sets
- **Default and Effect execution:** The default API converts results to neverthrow, so consumers do not manage an Effect runtime. The Effect API runs in the caller's context and scope and preserves interruption without starting a detached SDK runtime, and also provides the [FluxerClient](/projects/sdk/src/api/effect/service.ts) service (`FluxerClient.layer` and `FluxerClient.layerConfig` with optional `shutdownDrainMs` and `Config.Redacted` support) and native [sharding contracts](/projects/sdk/src/api/effect/sharding.ts) (`EffectSessionStore` and `EffectIdentifyCoordinator`)
- **Universal zero-dependency subpath entry points (`/core` and `/edge`):** The [core](/projects/sdk/src/core.ts) and [edge](/projects/sdk/src/edge.ts) entry points import zero Node.js built-ins, WebSocket, Effect or neverthrow modules, keep no shared cross-request I/O state and target Web-standard Fetch and Web Crypto runtimes, routing edge HTTP traffic through [http.ts](/projects/sdk/src/internal/transport/http.ts) with lazy runtime User-Agent metadata from [user-agent.ts](/projects/sdk/src/internal/transport/user-agent.ts) and fallback homepage metadata from [sdk-version.ts](/projects/sdk/src/internal/sdk-version.ts). Pure modules they re-export must stay free of runtime dependencies and Node built-ins
- **Opt-in workflow subpath entry points (`/preflight`, `/panels`, `/bulk`, `/health` and `/otel`):** The [preflight](/projects/sdk/src/preflight.ts), [panels](/projects/sdk/src/panels.ts), [bulk](/projects/sdk/src/bulk.ts), [health](/projects/sdk/src/health.ts) and [otel](/projects/sdk/src/otel.ts) entry points layer capability auditing, idempotent panel and reaction workflows, budget-bounded bulk reads and self-lockout-safe overwrites, PII-free HTTP health probes and zero-dependency Prometheus or duck-typed OpenTelemetry metrics over structural client and observer interfaces without adding third-party dependencies. The `package.json` `sideEffects` array lists only `./dist/internal/node-version.js`, `./dist/internal/effect-error-yield.js`, `./dist/errors.js`, `./dist/index.js`, `./dist/effect.js`, `./dist/testing.js` and `./dist/effect-testing.js` so bundlers preserve Node.js version checks and direct `yield*` support for `FluxerlyError` in `Effect.gen` while unused opt-in subpath entry points remain tree-shakeable

The [testing](/projects/sdk/src/testing.ts) and [Effect testing](/projects/sdk/src/effect-testing.ts) entry points create real clients and bots over an in-memory protocol-v1 gateway and HTTP transport supplied through the `transport` option. They also provide `createTestWorld`/`TestWorld` for multi-actor stateful simulation, `FluxerTestClient.layer` for providing both `FluxerTestClient` and `FluxerClient` services in Effect tests, a manual clock (`clock: "manual"` with `advance`) in the default API, and Effect `TestClock` integration in the native API

The default testing declarations stay free of Effect types. The test gateway owns filtering per Identify session, retains it across Resume and rejects emissions that upstream would suppress before consuming a sequence. Add a high-level helper only for a concrete use case, with clear cleanup responsibility and a reasonable maintenance cost

## Results and failures

- **Runtime outcomes:** Return a Result or a failing Effect only where the failure is a real runtime outcome: Network and other I/O operations, gateway commands, event waits and a collector's result. Invalid input to an operation that already returns a Result or Effect stays in that failure channel, because such input often comes from runtime data
- **Configuration misuse:** Misuse is not an outcome. Invalid creation options, registrations, event names and cache-lookup input throw `ConfigurationError` or the domain error in the default API and are defects in the native API
- **Missing bot token exception:** A missing or empty token passed to `runBot` is the exception, because it usually comes from the environment rather than the code. In both APIs, `runBot` reports it like a failed run and returns a `ConfigurationError` failure once the other options are valid
- **Local helpers, caches and callbacks:** Pure helpers return plain values in both APIs, with `try` variants returning a Result or Effect for untrusted text. Cache lookups such as `roles.get` return plain values in the default API and an Effect in the native API, and make no request. An Err result returned by any application callback is reported like a throw of its error

Error definitions, causes and sanitization enforce these invariants:

- **Shared error model:** Both entry points share expected-error definitions, classified by one readonly `_tag`. Every SDK error extends the [error base](/projects/sdk/src/errors.ts) with a stable `code`, an optional `hint`, frozen `details` and a standard `cause`. The code refines the tag for readers and must not become a second classification that callers branch on
- **Combined failures and cleanup:** The default API distinguishes expected failures and cancellation from SDK defects. If cleanup also fails, callers still observe the original failure or interruption, and the cleanup defect is neither reported as an expected error nor left only in logs. Both APIs keep a cleanup defect's original value, as the `SdkDefect` cause and reason or as the native Cause defect, and SDK error text such as messages, `toJSON` and `describeError` masks credential patterns in it
- **Cause mapping and preservation:** Effect reports a typed failure that occurs together with a defect as a defect that keeps the failure's value, and the SDK follows that rule. Map such a value like the typed failure it replaced, through the guard of `mapFailureCause` or `mapCause` in [Effect failures](/projects/sdk/src/internal/effect-failures.ts), so internal failure types such as `RestFailure` never reach callers. Preserve native Effect causes. A default-API `SdkDefect` carries every failure and defect value, including application-thrown values, and marks which side raised it
- **Application-raised read throws:** A throw while reading caller-supplied options or input, such as from a property getter or a caller AbortSignal listener method, is application-raised. Mark it where the SDK reads that input, through the [defect helpers](/projects/sdk/src/internal/defects.ts), rather than inferring the origin from the thrown value. Where SDK work runs in the same step, mark only the reads, so a fault in that work stays an SDK fault
- **Sanitized details and causes:** SDK-generated details stay allowlisted, provider error bodies keep only sanitized codes, messages and field paths, transport causes keep only an error code, and no error, detail or cause the SDK creates contains credentials

## Connection and recovery

### Lifecycle and admission

Creation validates local configuration without opening sockets or starting background work.
The [client](/projects/sdk/src/internal/client.ts) owns its credential reference, per-shard sessions and recovery loops, and one retained lifetime outcome. Readiness requires authentication and READY processing, not an open socket.
Starting, running and observing the outcome are separate operations. A competing start or run is rejected without disturbing the one in progress, a failed standalone startup permits reuse only after cleanup, and an accepted managed run owns one permanent lifetime.
Cancelling one outcome observer never consumes the retained outcome, and public state observation stays bounded rather than a lossless transition log

### Sharding and supervision

- **Per-shard loops and plan ownership:** Each assigned shard has its own recovery loop, session, sequence, heartbeat and backoff, while REST scheduling, subscription limits and cache limits apply across the client. The [shard plan](/projects/sdk/src/internal/sharding.ts) decides guild ownership, never cache contents or discovery hints, and an explicit plan never changes
- **Process ownership and Identify coordination:** Cross-process assignment stays application-owned, except that the [local supervisor](/projects/sdk/src/internal/supervisor.ts) splits a plan across the children it forks. A restarted child keeps its assignment, and only a reshard replaces the assignments. Identify commands across processes are coordinated only by an application-supplied identify coordinator or by that supervisor for its children, which consults such a coordinator when one is supplied
- **Account-wide supervisor limits:** The supervisor shares Fluxer's account-wide limits among its children: It relays a global rate-limit pause one child learns to the others and keeps one member request window for all of them. A child that gets no answer within a bounded time uses its own window and logs that once, so it never waits on its parent. Per-route rate limits stay per process unless a shared REST rate-limit coordinator is configured
- **Automatic shard sizing:** An automatic plan is sized at the first connect from the bot's guild count, never from `GET /gateway/bot`, and omitted settings start with one shard
- **Resharding on 4011:** When Fluxer closes a shard of either kind of plan with 4011 (sharding required), the client releases the old sessions' guild-scoped observations, counts again and moves every shard to a larger plan with new sessions, a bounded number of times per hour. The supervisor with `totalShards: "auto"` answers a child's 4011 the same way: It stops every child, counts again and starts children for a larger plan, at most 3 moves an hour, and fails beyond that limit

### Gateway transport, compression and resume

- **Outbound pacing and queues:** Outbound commands share one session-owned pacing history below Fluxer's payload limits, retained across in-process Resume and reset for Identify, while each socket attempt owns its bounded waiting queue. Cancellation or expiry withdraws unsent request commands and releases queue capacity exactly once, and disconnect abandons that attempt's queue. Presence retains one unsent status update per shard and measures spacing from actual transmission. Heartbeat, Identify and Resume are never delayed behind other commands
- **Bidirectional compression:** Persistent bidirectional `zstd-stream` compression ([zstd.ts](/projects/sdk/src/internal/gateway/zstd.ts)) uses `node:zlib` with FIFO serialized inbound and outbound streams, bounded window logs and an explicit per-frame decompressed byte ceiling. Both streams are destroyed when the socket attempt ends so reconnects and resumes always start fresh streams
- **Session persistence and resume fallback:** Resumable sessions are written only at shutdown after sockets close. A loaded session is marked as used before its Resume, so it is resumed at most once, and only within Fluxer's retention window and against the discovered gateway endpoint. If partial restored replay falls back to Identify, the shard clears guild-scoped observations and dependent resources at fallback and again at READY, including reads cached during the outage. Successful Resume retains those observations, except cached threads
- **Protocol and receive failures:** Invalid data from the server retries with a new session, bounded by a limit of consecutive protocol failures, while local receive rejections end the shard

### Shutdown, transport seam and signals

- **Shutdown and teardown:** Shutdown stops startup and recovery, shares cleanup across concurrent callers and awaits actual resource release, never reporting completion while abandoning an owned socket. When `runBot` receives a `teardown` callback, it runs once after `client.shutdown` (including any `drainMs` drain) completes whenever the client was created, without swallowing an earlier failure or defect
- **Draining shutdown:** A [draining shutdown](/projects/sdk/src/internal/client/drain.ts) first stops event intake and new [scheduled task](/projects/sdk/src/internal/scheduled-tasks.ts) runs and only waits, up to its deadline, for running and queued handler work, running scheduled tasks and in-flight REST requests. The ordinary shutdown that follows cancels what is left. The bot runner drains on a requested stop, and a supervised child drains when its parent stops it, keeping one second of the parent's grace period to close
- **Single transport seam:** All network I/O goes through one [transport seam](/projects/sdk/src/internal/transport/index.ts): The [http.ts](/projects/sdk/src/internal/transport/http.ts) module wraps `globalThis.fetch`, [socket.ts](/projects/sdk/src/internal/transport/socket.ts) wraps `ws` and [coordinator-server.ts](/projects/sdk/src/internal/transport/coordinator-server.ts) wraps `node:http` for the optional multi-host REST rate-limit coordinator sidecar, the `/health` probe server and the local `fluxerly dev` server. A caller transport replaces only the fetch and WebSocket implementations, while the SDK keeps its redirect, deadline, cancellation, size and rate-limit policies, and every HTTP request and gateway handshake carries one User-Agent
- **Process signals and termination:** Importing the SDK never installs process-signal handlers or terminates the process. Only the [bot runner](/projects/sdk/src/internal/bot-runner.ts) handles signals: By default in the default API, and only on explicit opt-in in the Effect API, whose launcher may already handle them. The runner removes its listeners when the run ends and sets `process.exitCode` after a failed run unless the application opts out. Only the supervisor terminates processes, limited to its own unresponsive children

## User-handler failures

- **Isolation and routing:** Isolate application failures from unrelated work and SDK defects, and never automatically retry a handler that may have performed an external action. Errors are never silent. Every application failure without a returned result, including handlers, commands, scheduled tasks, collector callbacks and filters, cleanup progress, cache callbacks, state observers and overflow, reaches exactly one destination: The subscription's `onError` hook, then the client's `onError` hook, then an Error record from the [failure reporter](/projects/sdk/src/internal/failures.ts)
- **Returned Err results and reports:** A callback that returns or resolves an Err result fails with its error, through [throwIfErr](/projects/sdk/src/internal/failures.ts), so returning a failed Result cannot hide a failure. A report carries the original thrown value unchanged with its stack and cause chain, plus event, command, subscription and message identifiers, while native reports also keep the Effect cause. Reporting never throws and never alters handler scheduling, subscription lifetime or operation outcomes
- **Rejection deduplication:** A rejection is logged once unless the handler fails more than one second later. A `rest.rejected` Warn raised inside a handler invocation waits in that invocation's [rejection scope](/projects/sdk/src/internal/rejection-scope.ts) until the invocation ends or for at most one second. A handler failure logged at Error replaces only the held record for that rejection's identity, directly or in its bounded cause chain, and domain error conversions retain a private weak identity link without changing the public cause
- **Late or handled rejections:** A later handler failure also logs its own record, because the Warn has already been emitted, and a rejection the application handles or passes to an `onError` hook still logs the Warn
- **Intentional discards:** Any intentional discard in SDK source carries an `allow-silent:` comment naming where the failure is observed, enforced by the [silent-discard check](/projects/sdk/scripts/silent-discards.js), which runs with SDK lint

## Delivery, requests and caches

### Event intake and subscriptions

[Event intake](/projects/sdk/src/internal/events.ts) owns per-subscription scheduling and bounded delivery. Overflow affects only its own subscription, which drops waiting events or ends by its overflow policy, rather than restarting the gateway, and shutdown discards pending delivery unless a draining shutdown first lets queued handler events run.
A partitioned subscription starts events in receive order per key and runs at most one invocation per key, selecting from its own bounded queue

### REST scheduling, singleflight and rate-limit coordination

- **Client and multi-host coordination:** [REST](/projects/sdk/src/internal/rest.ts) coordinates requests and rate state within one client by default, sharing global pauses across supervised children and supporting an optional multi-host `RateLimitCoordinator` ([rate-limit-coordinator.ts](/projects/sdk/src/rate-limit-coordinator.ts), [http-coordinator.ts](/projects/sdk/src/internal/rest/http-coordinator.ts))
- **HTTP coordinator sidecar:** The built-in HTTP/JSON coordinator sidecar reuses the SDK's bounded rate-limit state machine, caps request bodies at `maxBodyBytes` (default 8 KiB), validates every JSON field and verifies optional bearer tokens with `crypto.timingSafeEqual`. Coordinator clients bound calls with `AbortSignal.any` and fail open to `{ delayMs: 0 }`, logging `ratelimit.coordinatorUnavailable` at Warn at most once a minute so a dead or slow sidecar never blocks Fluxer API delivery
- **Retries and delivery semantics:** Mutations retry only after a confirmed rate-limit rejection, and eligible reads use their documented bounded retries. Cancellation or a lost response after dispatch cannot establish non-delivery or rollback, and multi-step workflows are not transactions
- **Singleflight read coalescing:** Per-client [singleflight](/projects/sdk/src/internal/singleflight.ts) coalescing deduplicates concurrent in-flight reads under one canonical key: Each waiter keeps its own deadline and interruption scope, cancelling one waiter detaches only that waiter, cancelling the last waiter or shutting down interrupts the shared fiber, and every entry is removed before publishing its result so failures never poison subsequent calls

### Raw requests and typed documents

Requests the SDK encodes fail locally when their text holds a lone surrogate, because Fluxer answers one with HTTP 503 and stores nothing, while a caller-described body is sent as given. Caller-described requests share the same admission, rate learning and retry rules, accept only relative API paths that cannot change the origin or carry a webhook credential, and appear in logs only as masked route templates. A typed route call becomes such a request after its path parameters are checked and each is encoded as one path segment. Only the compiler checks that the route is listed and its fields match, and the [generated route types](/projects/sdk/src/rest-routes.ts), like the raw event's [payload types](/projects/sdk/src/gateway-payloads.ts), describe Fluxer's documents without checking responses or dispatches at runtime

### Caches, snapshots, voice and stages

Byte budgets bound accounted data, not heap or process memory. Automatic sharding and [saved-session cache refill](/projects/sdk/src/sharding.ts) may traverse communities. Other cache work adds no background traversal or prefetch and retains no member roster

Fluxer is the source of truth, and optional client-owned caches enforce these invariants:

- **Intake and previous snapshots:** Caches bound what they retain and apply gateway intake before subscribers see an event. A change event carries the snapshot its cache held just before intake applied it as `EventContext.previous`, read without counting as a cache hit or changing eviction order, never fetched or copied
- **Gap invalidation:** A connection gap invalidates older observations, so a pre-gap request can neither repopulate a snapshot nor evict a newer one
- **Resume and new sessions:** Guild-scoped snapshots stay while a shard resumes, because Fluxer's Resume replays every missed dispatch that changes them or refuses the session, and are released when the shard starts its first or a new session. That release happens as READY is accepted, before any later dispatch of the session is applied, so the communities Fluxer sends after READY refill the caches
- **Threads and failure isolation:** Cached threads are released when a Resume completes, because Fluxer never replays thread list syncs. Cache and reporting failures never change a successful REST result or event delivery

Conflict-fenced L2 cache snapshot export, import and optional `cache.snapshotStore` sync ([cache-snapshot.ts](/projects/sdk/src/internal/cache-snapshot.ts)) reject incompatible envelope versions, shard counts or `messageFields` selections before modifying any store, skip expired or live-touched entries unless `overwriteExisting` is enabled, deep-freeze hydrated values and reject imports on closing or closed clients

Voice signaling through `voice.joinAndWait` ([voice-workflow.ts](/projects/sdk/src/internal/voice-workflow.ts)) serializes concurrent joins per shard, registers `voiceServerUpdate`, `voiceJoinQueued`, `gatewayError` and shard-state listeners before sending opcode 4, releases the shard queue permit immediately upon `voiceJoinQueued` and tears down active join listeners on grant, refusal, timeout, disconnect, closure or interruption. A lightweight post-send passive shard watcher is retained when a join expires or is cancelled after sending opcode 4 without receiving a matching grant, `voiceJoinQueued` or an immediate refusal (including when a deferred refusal is reported on expiry), detaching once the unmatched gateway response arrives, the shard disconnects or the client closes. An opcode 12 refusal arriving while an earlier timed-out or cancelled join on the same shard is still unresolved is deferred until a matching grant, `voiceJoinQueued` or another refusal resolves the active join, and is reported as `refused` if the wait expires with no further reply. Opt-in `cache.voiceStates` ([voice-cache.ts](/projects/sdk/src/internal/voice-cache.ts)) keys observations by `${guildId}:${connectionId}` so simultaneous voice connections per user per guild stay distinct, and removes disconnected states (`channelId === null`) without tombstones

Stage operations ([stages.ts](/projects/sdk/src/internal/stages.ts)) validate REST and gateway payloads into frozen camelCase snapshots without retaining stage state, while REST writes share channel or guild rate-limit ownership

## Logging

The [client logger](/projects/sdk/src/internal/logging.ts) emits one record shape with a level, category, stable code, message and safe fields.
Clients log lifecycle, reconnects, long rate-limit waits, drops, shutdown and application failures by default, and Debug records per category through settings or `FLUXERLY_DEBUG`.
Every drop is recorded and counted in client diagnostics. Only Debug records may cover expected, high-volume outcomes such as unmatched commands.
Native execution logs through the caller's Effect logger with `fluxerly.*` annotations and carries a Cause of masked copies, never the original failure values. Advanced logger integration stays in the Effect entry point, keeping default public declarations free of Effect types

Application errors appear with their name, string code, message, stack, cause chain up to four levels and first ten AggregateError members, while other error properties are left out and the original value stays on `FailureReport.error`. Provider data is sanitized, and recognized credentials are never logged

Unsafe payload settings control SDK gateway and REST payload capture. Application error messages and stacks can still contain private message content, so redact that content before sharing logs. Credential masking still applies, and no customization bypasses it

Log lifecycle events where connections are managed rather than reconstructing them from coalesced state. Logging adds no persistence ownership and never alters operation outcomes.
The [observer](/projects/sdk/src/internal/observer.ts) set by the `observe` client option belongs to the client logger. It receives frozen measurements of REST attempts, rate-limit waits, reconnects, resumes and handler invocations, carrying only route templates, names, codes, counts and durations. An observer fault is counted like a log sink fault and never changes SDK work.
HTTP 401 and 403 rejections, which persist until someone changes the token or permissions, log one deduplicated Warn per route and code even when the application handles the Result.
Every record code and error code has an entry in the [code catalogue](/projects/sdk/src/internal/code-catalogue.ts), which the website's error and log codes page is generated from

## Naming

Use concrete verbs with the containing object as subject, as in `client.connect`, and the same names in both entry points without an Effect suffix.
Use `create` for construction without background work, `connect` for readiness, `run` for owned execution, `waitFor` for observation, `fetch` for remote retrieval, `get` for local lookup and `shutdown` for permanent, awaited cleanup.
Subscriptions, collectors and observers end with `close`, which returns at once. Subscriptions expose `waitForClose` and collectors expose `result` to await cleanup and the final outcome.
Name units explicitly, such as `timeoutMs`, and use `is`, `has` or `can` for boolean conditions.
Pass settings as named option objects rather than boolean positionals, and require an explicit `confirm: true` for irreversible bulk deletion

Lists follow one convention. Members named `fetchAll`, `fetchFor<Owner>` or `fetchBans` return a complete list from one response.
A `fetchPage` or `fetch<List>` member returns one page, and the matching `iterate` or `iterate<List>` member lazily traverses all pages of the same list with explicit bounds. A `search` member returns one page and pairs with `iterateSearch`

## Validation requirements

Validate both APIs, their execution differences and packed consumer imports of every public entry point.
Cover admission races, readiness, retry limits and server waits, cancellation ownership, retained outcomes, awaited cleanup, combined failures, handler isolation, diagnostic privacy, native context preservation, bounded state delivery, late observers and unavailable or reset latency values.
Compare provider projections with a pinned producer schema and implementation, account for omitted fields explicitly, and trace referenced validators to their definitions.
Test values flowing between public operations and equivalent default and native workflows, including malformed JavaScript structures at documented validation boundaries. A fixture copied from the SDK's own shape cannot establish provider completeness.
Use separate runtime and consumer type checks, including natural process exit where resource ownership matters.
Use [development checks](/docs/REPOSITORY.md#development-checks) for commands and public source comments for the behavior under test
