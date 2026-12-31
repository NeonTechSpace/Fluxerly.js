# Repository guide

This guide covers contributor setup, the code map and checks

Contribution policy is in [Contributing](/docs/CONTRIBUTING.md). Maintainer access
and permission commands are in
[contribution administration](/docs/CONTRIBUTIONS.md)

## Quick start

1. Install the Node.js version recorded in [projects/.node-version](/projects/.node-version)
2. Install pnpm through its [official installation guide](https://pnpm.io/installation). The workspace's `devEngines` setting then downloads and switches to the recorded pnpm 12 release automatically
3. From [projects/](/projects/), run `pnpm install --frozen-lockfile`
4. Run `pnpm check` from the same directory to validate contribution tooling, the SDK, release tooling and website
5. Find code through the [project areas](/docs/REPOSITORY.md#project-areas), with public API documentation in SDK source comments and user guides in `projects/web/content/guides/`

## Project areas

| Location | Purpose |
| --- | --- |
| [SDK](/projects/sdk/) | The Fluxer-native JavaScript SDK, with the package identity in its [manifest](/projects/sdk/package.json) |
| Website (`projects/web/`) | The public website and documentation, combining handwritten guides with a generated public API reference, with its own manifest (`projects/web/package.json`) and rules ([AGENTS.md](/projects/web/AGENTS.md)) |
| [Release tooling](/projects/release/) | Changesets planning, immutable candidates, registry reconciliation and exact-source GitHub announcements |
| [Documentation](/docs/) | Repository Markdown documents, including the public [README](/docs/README.md) and this guide |

| Area | Entry points and ownership |
| --- | --- |
| Public API | The [default](/projects/sdk/src/index.ts), [Effect](/projects/sdk/src/effect.ts), [default testing](/projects/sdk/src/testing.ts) and [Effect testing](/projects/sdk/src/effect-testing.ts) entry points re-export the public surface. Interfaces live under [src/api/default/](/projects/sdk/src/api/default/) and [src/api/effect/](/projects/sdk/src/api/effect/), bound once through the [operation table](/projects/sdk/src/internal/binding/operations.ts) |
| Client and transport | [Client](/projects/sdk/src/internal/client.ts), [gateway](/projects/sdk/src/internal/gateway.ts), [REST](/projects/sdk/src/internal/rest.ts) and [instance discovery](/projects/sdk/src/internal/instance.ts) own lifetime, recovery, admission and endpoint trust, with parts in `client/`, `gateway/` and `rest/`. [Transports](/projects/sdk/src/internal/transport/) form the only network seam |
| Sharding and processes | [Shard planning](/projects/sdk/src/internal/sharding.ts) assigns guilds to shards. [Supervisor](/projects/sdk/src/internal/supervisor.ts) manages its child processes and coordinates Identify requests, global rate-limit pauses and member requests across them |
| Resource operations | Resource-named modules in [internal/](/projects/sdk/src/internal/) validate requests and project REST/gateway data, including [stages](/projects/sdk/src/internal/stages.ts) and [voice signaling](/projects/sdk/src/internal/voice-workflow.ts). Shared REST owns scheduling. [Application](/projects/sdk/src/internal/application.ts) is bot-token read-only, while [OAuth](/projects/sdk/src/internal/oauth.ts) owns explicit token operations with application-owned consent, storage and refresh coordination |
| Validation and failures | [API errors](/projects/sdk/src/api-errors.ts), [input validation](/projects/sdk/src/input-validation.ts), [field text](/projects/sdk/src/internal/field-text.ts) and [Effect failures](/projects/sdk/src/internal/effect-failures.ts) own rejection classification, safe metadata, request-only text normalization and cause preservation |
| Events and gateway requests | [Events](/projects/sdk/src/internal/events.ts), [presence](/projects/sdk/src/internal/presence.ts), [counts](/projects/sdk/src/internal/counts.ts) and [member chunks](/projects/sdk/src/internal/member-chunks.ts) own bounded delivery and cleanup. [Gateway requests](/projects/sdk/src/internal/gateway-requests.ts) shares local admission between count and member requests, without retaining rosters or counts |
| Retention and traversal | [Cache](/projects/sdk/src/internal/cache.ts), [cache snapshots](/projects/sdk/src/internal/cache-snapshot.ts) and resource-specific cache modules (including [voice-cache.ts](/projects/sdk/src/internal/voice-cache.ts)) control what is kept, resolve conflicting updates, fence L2 snapshot hydration and invalidate stale values. [Pagination](/projects/sdk/src/internal/pagination.ts), [collectors](/projects/sdk/src/internal/collector.ts) and [reaction collectors](/projects/sdk/src/internal/reaction-collector.ts) limit retained data and clean up after use |
| Resource workflows | [Member search](/projects/sdk/src/internal/member-search-workflow.ts), [message search](/projects/sdk/src/internal/message-search-workflow.ts), [message cleanup](/projects/sdk/src/internal/message-cleanup.ts) and [voice signaling](/projects/sdk/src/internal/voice-workflow.ts) combine operations with bounded work. [Panel queue](/projects/sdk/src/internal/panel-queue.ts) and [reaction controllers](/projects/sdk/src/internal/reaction-controllers.ts) hold the ordering behind the panels entry point for both APIs. [Permissions](/projects/sdk/src/internal/permissions.ts) and [role hierarchy](/projects/sdk/src/internal/role-hierarchy-workflow.ts) provide checks, not action authorization |
| Files and transfers | [Multipart](/projects/sdk/src/internal/multipart.ts), [transfer sources](/projects/sdk/src/internal/transfer-source.ts), [uploads](/projects/sdk/src/internal/uploads.ts), [attachment refresh](/projects/sdk/src/internal/attachment-refresh.ts) and [response JSON](/projects/sdk/src/internal/response-json.ts) own framing, byte validation, plans and bounded reads. REST owns scheduling, credentials and transfer execution |
| Optional local tools | [Helpers](/projects/sdk/src/helpers.ts), [colors](/projects/sdk/src/colors.ts), [text](/projects/sdk/src/text.ts) and [builders](/projects/sdk/src/builders.ts) produce local values. [Commands](/projects/sdk/src/internal/commands.ts), [command guards](/projects/sdk/src/internal/command-guards.ts), [arguments](/projects/sdk/src/command-arguments.ts) and [help](/projects/sdk/src/internal/command-help.ts) use existing subscriptions, without owning delivery |
| CLI | The [CLI entry point](/projects/sdk/src/cli.ts) dispatches the 10 shipped `fluxerly` subcommands (`init`, `agents`, `doctor`, `audit`, `verify`, `simulate`, `dev`, `codes`, `triage` and `invite`), backed by `internal/*-command.ts`, [starter-project.ts](/projects/sdk/src/internal/starter-project.ts), [agents-section.ts](/projects/sdk/src/internal/agents-section.ts) and [simulate-export.ts](/projects/sdk/src/internal/simulate-export.ts) |
| Diagnostics and timers | [Logging](/projects/sdk/src/internal/logging.ts) provides safe diagnostics and opt-in measurements. [Logical scheduling](/projects/sdk/src/internal/logical-scheduler.ts) manages timers tied to SDK work, separate from host watchdogs and protocol wall time. [Scheduled tasks](/projects/sdk/src/internal/scheduled-tasks.ts) run application work from `client.schedule` on those timers within the client's lifetime |

Key boundaries within the first two areas:

- **Public API details:** Public resource modules define their types and operation errors. The Effect entry point also exposes the [FluxerClient](/projects/sdk/src/api/effect/service.ts) service (`layer` and `layerConfig`) and native [sharding contracts](/projects/sdk/src/api/effect/sharding.ts) (`EffectSessionStore` and `EffectIdentifyCoordinator`). The testing entry points expose test clients, bots, `createTestWorld`/`TestWorld`, `FluxerTestClient.layer` and fixtures over an in-memory transport in [internal/testing/](/projects/sdk/src/internal/testing/)
- **Client and transport details:** Gateway includes persistent bidirectional [zstd-stream compression](/projects/sdk/src/internal/gateway/zstd.ts), while REST includes [singleflight](/projects/sdk/src/internal/singleflight.ts) read coalescing and the optional HTTP/JSON [rate-limit coordinator](/projects/sdk/src/internal/rest/http-coordinator.ts). The network seam covers [http.ts](/projects/sdk/src/internal/transport/http.ts), [socket.ts](/projects/sdk/src/internal/transport/socket.ts) and [coordinator-server.ts](/projects/sdk/src/internal/transport/coordinator-server.ts), sharing [decoders](/projects/sdk/src/internal/decode/) and [protocol codes](/projects/sdk/src/internal/protocol/gateway.ts), while [rate limits](/projects/sdk/src/internal/rate-limits.ts) use [resource-partition metadata](/projects/sdk/src/internal/rate-limit-templates.ts) rather than fixed provider limits

Use [SDK tests](/projects/sdk/tests/) for behavior checks and [packed consumers](/projects/sdk/tests/packaging/consumers/) for package-boundary checks. SDK tests are grouped into 12 folders:

| Folder | Coverage |
| --- | --- |
| `support/` | Shared fixtures, `fixtureHost()` loopback isolation, quiet-output capture and wait deadlines |
| `unit/` | Local helpers, validation, CLI commands, builders and the Vitest isolation policy |
| `client/` | Client lifetime, transport, sharding, supervision, rate-limit models, wire fuzzing and chaos simulation |
| `resources/` | One folder per client namespace, plus cross-resource validation and cache checks |
| `events/` | Delivery, partitioning, middleware, collectors and raw gateway events |
| `logging/` | Structured log records, masking, observers, rejection identity and failure-catalogue checks |
| `testing/` | In-memory `createTestClient`, `createTestBot`, `createTestWorld`, `FluxerTestClient.layer`, manual clock and Effect interruption tests |
| `types/` | Compile-time type tests for binding parity, narrowing, error matching, raw events and REST calls |
| `contract/` | Public API shape baseline, runtime export inventory, public-client parity, OpenAPI conformance, gateway docs field coverage, gateway capture replay, generated REST route and gateway payload freshness, agent docs snippet checks, typecheck complexity and opt-in upstream source checks |
| `packaging/` | Packed tarball, npm consumer, `fluxerly init`, guide snippet and bundled example checks |
| `perf/` | Opt-in local performance and REST queue-byte budget harnesses |
| `live/` | Opt-in Fluxer sandbox harnesses and their offline local tests |

All 6 example folders under [projects/sdk/examples/](/projects/sdk/examples/) (`starter`, `small-bot`, `moderation`, `reaction-roles`, `tickets` and `welcome`) ship with the npm package, power `fluxerly init --example <name>` and website guide embeds, export their options as `bot` and start only under `import.meta.main`. Their `node:test` suites run under `test:examples`, and `test:package` compiles them, verifies each `bot.js` matches its `bot.ts` and imports each into `createTestBot`.
The build emits ignored files under `projects/sdk/dist/`, which must not be edited by hand

For shared error changes, start at [REST classification](/projects/sdk/src/internal/rest/classify.ts) and [cause preservation](/projects/sdk/src/internal/effect-failures.ts).
Operation error constructors live with their public resource types, not only in errors.ts. Message failures have their own [module](/projects/sdk/src/message-errors.ts).
Use [local validation checks](/projects/sdk/tests/unit/input-validation.test.ts), [provider rejection checks](/projects/sdk/tests/resources/webhooks/webhooks.test.ts) and [combined cleanup failures](/projects/sdk/tests/client/cleanup-failures.test.ts) for their distinct boundaries.
For client lifetime changes, [network checks](/projects/sdk/tests/client/network.test.ts) cover startup and closure, [recovery checks](/projects/sdk/tests/client/recovery.test.ts) cover retry/resume, and [supervisor child failures](/projects/sdk/tests/client/supervisor/supervisor-child-failures.test.ts) cover process ownership

The [SDK import rule](/projects/sdk/AGENTS.md) uses package-private `#sdk/*` aliases across source areas, with short sibling imports kept relative.
The SDK manifest maps these aliases to compiled output by default. TypeScript's NodeNext build resolves that output mapping back to source.
The [test compiler configuration](/projects/sdk/tsconfig.test.json) and [Vitest configuration](/projects/sdk/vitest.config.ts) enable the `fluxerly-source` condition to select source directly.
Built-process and packed-consumer checks use default resolution, without that condition.
Source-module identity tests guard against accidentally testing stale output. Packed checks verify the shipped mapping, runtime target and public declaration preservation

See [technology choices](/docs/TECHNOLOGY.md) for tooling and support policy, and [SDK contracts](/docs/SDK-CONTRACTS.md) for cross-cutting implementation constraints

## Shared files

The development workspace root is [projects/](/projects/), separate from the repository root.
Run shared pnpm commands from that directory

| File | Purpose |
| --- | --- |
| [AGENTS.md](/AGENTS.md) | Repository-specific instructions for coding agents |
| [projects/package.json](/projects/package.json) | Private workspace root and accepted pnpm major |
| [projects/pnpm-workspace.yaml](/projects/pnpm-workspace.yaml) | Includes the SDK, release tooling and website in one workspace, and holds the security overrides for parents that pin a vulnerable dependency, each with its reason, and the dependency patches in [projects/patches](/projects/patches/) that an override needs |
| [projects/pnpm-lock.yaml](/projects/pnpm-lock.yaml) | Shared, generated dependency lockfile for the workspace |
| [projects/.node-version](/projects/.node-version) | Development and CI Node.js version pin, separate from the supported Node.js versions for bots |
| [.gitattributes](/.gitattributes) | Shared Git text and line-ending rules |
| [.github/CODEOWNERS](/.github/CODEOWNERS) | Review ownership for the repository, workflows and release tooling |
| [SECURITY.md](/docs/SECURITY.md) | Supported versions and private vulnerability reporting |
| [LICENSE](/LICENSE) | Apache-2.0 license for the SDK, website code and art, and authored documentation |

See [technology choices](/docs/TECHNOLOGY.md#shared-development-tooling) for the development Node pin, pnpm selection and update procedure, and [consumer support](/docs/TECHNOLOGY.md#consumer-support) for the per-line Node.js minimums and its [support policy](/docs/TECHNOLOGY.md#support-policy)

## Placement and scope

- Keep project-specific dependencies and tooling in the project that uses them
- Keep shared development tooling in projects/, not at the repository root
- Reserve the repository root for repository-wide documents and settings
- Place ignore rules where needed, preferring project scope without adding an ignore file to every internal module
- Add source, test, and output directories when their contents or tooling require them
- Update this guide when project responsibilities or navigation change

The workspace root, website and SDK manifests are private packages.
SDK releases publish a separately staged package under the public package identity, following the [registry publication contract](/docs/RELEASING.md#registry-publication-contract)

## Development checks

Run these commands from [projects/](/projects/) using the development Node version

| Command | Purpose |
| --- | --- |
| `pnpm install --frozen-lockfile` | Install the recorded dependency graph |
| `pnpm build` | Compile the SDK with TypeScript 7 and build its documentation website |
| `pnpm --filter @neontechspace/fluxerly format` | Format SDK source, tests and configuration with Prettier |
| `pnpm --filter @neontechspace/fluxerly format:check` | Check SDK formatting without writing files |
| `pnpm --filter @fluxerly/release format` | Format release tooling source and tests with Prettier |
| `pnpm --filter @fluxerly/release format:check` | Check release tooling formatting without writing files |
| `pnpm format:scripts` | Format shared workspace scripts under [projects/scripts/](/projects/scripts/) with Prettier |
| `pnpm format:check:scripts` | Check shared workspace scripts formatting without writing files |
| `pnpm lint` | Run Oxlint across the SDK, release tooling, workspace scripts and website, plus `@effect/tsgo`, Knip, CSpell, [docs-links.mjs](/projects/scripts/docs-links.mjs), SDK invariant linters and em-dash scans. Oxlint warnings do not fail the check |
| `pnpm --filter @neontechspace/fluxerly exec effect-tsgo patch --typescript` | Show Effect diagnostics and fixes in an editor that uses the workspace TypeScript 7. It replaces the local compiler, so `pnpm build` then also prints Effect suggestions. Run the same command with `unpatch` to restore it |
| `pnpm verify:changed` | Fast local loop: Run only the check groups (`contributions`, `release`, `sdk`, `web`) affected by files changed since `main` plus uncommitted changes |
| `pnpm parity:check` | Run the unified offline Fluxer contract verifier ([fluxer-parity.mjs](/projects/sdk/scripts/fluxer-parity.mjs)) across error codes, domain constants, bit flags, media-proxy rules, gateway protocol and ledger truthfulness, OpenAPI bot routes, inherited and operation-specific query parameters on bot and OAuth routes, and pin freshness. Pass `--sync` to refresh pinned copies from `raw.githubusercontent.com` |
| `pnpm parity:report` | Print the full Fluxer contract parity matrix from [fluxer-parity.mjs](/projects/sdk/scripts/fluxer-parity.mjs) (`--report`) |
| `pnpm check:parity` | Fast parity preset (`--preset parity`): Run SDK contract parity tests, pin-freshness test and website pin/endpoint tests, building the SDK only when needed |
| `pnpm check:sdk:fast` | Fast SDK inner-loop preset (`--preset sdk-fast`): Run SDK build, typecheck, public-client contract and changed-file Vitest unit tests (or core contract suites when no SDK files changed) |
| `pnpm check:web:fast` | Fast website inner-loop preset (`--preset web-fast`): Run `web generate` (reusing an existing `dist/` when present, otherwise `web build`), Astro typecheck and website tests |
| `pnpm check:docs-gate` | Fast documentation-gate preset (`--preset docs-gate`): Run SDK build, public-client contract, `web generate`, Markdown link checks, agent-docs sync check and em-dash scans across repository, SDK and website |
| `pnpm check` | Run every check group except `public` (contributions, workspace scripts, release tooling, SDK and website) through [check.mjs](/projects/scripts/check.mjs). Each step starts as soon as its prerequisites pass |
| `pnpm check:all` | Run every check of `pnpm check` plus `test:npm`, the full `test:browser` screen sweep and `test:versions` in one deduplicated run without repeating the website build, tests or Astro type check |
| `node scripts/check.mjs sdk web` | Run only the named groups of `pnpm check`: `contributions`, `release`, `sdk`, `web`, or `public` for the deployed site, side by side in the same way. The `web` and `public` groups expect a built SDK. Pass `--fail-fast` to cancel remaining queued and running siblings on the first failure |
| `pnpm --filter @neontechspace/fluxerly test:cli` | Run the tests of the `fluxerly` command, including those that press keys in a real terminal. Build the SDK first |
| `pnpm --filter @neontechspace/fluxerly test:cli-walk` | Walk through `init`, `simulate`, the generated project's tests and type check, `invite`, `doctor`, `audit`, `agents`, `triage` and `dev` as typed in a shell, with the packed SDK from a registry on this computer and other packages from npm. Build the SDK first. [CLI platforms](/.github/workflows/cli-platforms.yml) runs both on Windows and macOS |
| `pnpm --filter @neontechspace/fluxerly exec vitest run <test-file>` | Run one SDK Vitest test file directly from source (pass a path under `projects/sdk/tests/`) |
| `node --import ./scripts/no-fluxer-network.mjs --test <file>` | Run one Node test runner file under the offline Fluxer network guard (for website, release, contribution or example tests) |
| `pnpm verify:deep` | Run the deeper fuzz, model-based property and chaos suites with 500 cases per target. Set `FLUXERLY_FUZZ_SEED` and `FLUXERLY_MODEL_SEED` to replay a seed. The weekly [Deep verify](/.github/workflows/deep-verify.yml) workflow runs this command on a fixed schedule |
| `pnpm --filter @neontechspace/fluxerly test:public-contract` | Check paired client namespace names, runtime keys, structural parameter/result parity and JSDoc presence |
| `pnpm --filter @neontechspace/fluxerly test:npm` | Check npm installation of the packed SDK and required Effect peer |
| `pnpm docs:dev` | Build the SDK, generate its public reference and start local Astro development |
| `pnpm docs:dev:skip-build` | Generate the public reference from the existing SDK build and start local Astro development, without rebuilding the SDK |
| `pnpm --filter fluxerly-docs test:browser` | Check the built website in Chromium on every screen size. Pass `--quick` for a sample, or `--changed` (with optional `--base=<commit>`) for only reachable parts and pages |
| `pnpm --filter fluxerly-docs check:ui --changed` | During website work: Stop at once when the changed files reach nothing on the website, otherwise build the site, then run the Astro type check, the website tests and `test:browser --changed` side by side. Also accepts `--skip-build` (reuse existing `dist/`), `--skip-tests` (omit `pnpm test`), `--only=<parts>` (comma-separated sweep checks) and `--quick` |
| `pnpm --filter fluxerly-docs test:versions` | Check version switching, using made-up releases |
| `node release/upstream.js` | Compare the reviewed [repository pin](/projects/release/upstream/manifest.json) against Fluxer's OpenAPI document, gateway docs, rate-limit buckets, `sourceFacts`, `sourceTrees` and voice-related folders. Accepts `--commits` (group watched commits by bot area), `--full` (untruncated report) and `--json` (structured output). See [Updating the Fluxer pin](/docs/REPOSITORY.md#updating-the-fluxer-pin) for the one-command update checklist, cache layout and automated drift workflow |
| `pnpm --filter @neontechspace/fluxerly test:upstream:guild-features` | Opt-in current Fluxer toggle-set and cloning-guard source comparison, requiring authenticated `gh`. No provider requests or mutations |
| `pnpm --filter @neontechspace/fluxerly test:upstream:gateway` | Opt-in current Fluxer Gleam and Rust gateway contract comparison (opcodes, close codes, limits, visibility delete shape, reaction debounce and permission counts), requiring authenticated `gh`. Add `-- --pinned` to verify against the repository pin. No provider requests or mutations |

Details for the aggregate checks above:

- **Lint coverage (`pnpm lint`):** Lints SDK code and tests, release tooling, workspace scripts and website `scripts`, `src`, `tests` and `functions` with Oxlint. Also checks SDK Effect code with `@effect/tsgo`, unused files and exports with Knip, spelling with CSpell, repository and canonical agent Markdown links with [docs-links.mjs](/projects/scripts/docs-links.mjs), SDK transport-seam isolation (`lint:network`), loopback fixture isolation (`lint:test-invariants`), `allow-silent:` discard annotations (`lint:discards`), shared failure-mapping helpers (`lint:mapping`) and em-dash bans across tracked files
- **Aggregate runner (`pnpm check`):** Runs contribution tooling tests, workspace script lint and formatting, `agent docs sync` (`sync-agent-docs.mjs --check`), workspace unused checks, repository em-dash scans and Markdown link validation, release tooling types, lint, formatting, unused checks and tests, SDK formatting, lint, `sdk parity` (`fluxer-parity.mjs --summary`), `sdk unit tests`, `sdk process tests`, build, examples, `sdk packaging`, public-client contract, types and packed consumers, and website lint, unused checks, build, types, tests and search ranking. The [check.mjs](/projects/scripts/check.mjs) runner starts each step as soon as its prerequisites pass, prints each result with its time, supports `--fail-fast` to cancel siblings on the first failure, and with `CHECK_RESULTS_FILE` writes JSON for the [job summary action](/.github/actions/summary/action.yml)
- **Browser screen sweep (`test:browser`):** With `--changed`, [changed.mjs](/projects/web/scripts/checks/changed.mjs) selects only the parts and pages reachable from files changed since HEAD left `main`, and `--base=<commit>` compares with that commit instead (as CI does for a pull request's base or push start commit). The full sweep runs in the [Screens workflow](/.github/workflows/screens.yml) after each push to `main` that changes what the website builds from

### Formatting and test execution

Formatting runs across the SDK (respecting its [.gitignore](/projects/sdk/.gitignore) to exclude build output and local sandbox files), the release tooling JavaScript modules under [projects/release/](/projects/release/) and the shared workspace scripts under [projects/scripts/](/projects/scripts/), all sharing [projects/sdk/.prettierrc.json](/projects/sdk/.prettierrc.json).
The website and repository Markdown documents remain outside these formatting commands.
[Technology choices](/docs/TECHNOLOGY.md#shared-development-tooling) record the Prettier settings

Local networking checks use owned loopback fixtures via `fixtureHost()`, not Fluxer credentials or live sessions

Local SDK test runs scale dynamically from `os.availableParallelism()` via [concurrency.mjs](/projects/scripts/concurrency.mjs), staying gentle on 2 to 4 core machines (1 worker on 2 to 3 cores, 2 on 4 cores) and capping multi-core hosts near 65% CPU (up to 16 unit workers). Unit tests run in Vitest worker threads, while test files that start child processes run as a second stage in forked processes with fewer workers so their child processes cannot saturate the host. CI runners use every thread. Explicit `VITEST_MAX_WORKERS` or `FLUXERLY_MAX_CONCURRENCY` values override the limit for local investigation without skipping tests or changing their deadlines

### Fuzzing and runtime compatibility

The [wire fuzz check](/projects/sdk/tests/client/wire-fuzz.test.ts) sends seeded mutations of valid Fluxer payloads through REST reads and gateway dispatches of both APIs, with a small fixed case count in `pnpm check`.
For a deeper local run, `FLUXERLY_FUZZ_ITERATIONS` sets the cases per target and API. A failure names its seed, and `FLUXERLY_FUZZ_SEED` with at least as many cases replays it, for example `FLUXERLY_FUZZ_SEED=7 FLUXERLY_FUZZ_ITERATIONS=3000 pnpm exec vitest run tests/client/wire-fuzz.test.ts --maxWorkers=1` from `projects/sdk/`

When changing runtime compatibility, run the packed-consumer check on the SDK manifest's `engines.node` minimum as well as the development runtime.
Use `pnpm --filter @neontechspace/fluxerly test:package` after building with the development runtime.
The check reports its actual Node version and uses that executable for its isolated consumers.
The npm consumer check runs the exact SDK development-only npm CLI pin on that same Node executable.
It does not depend on npm being bundled with the Node installation or install npm for SDK users

Package and npm checks reuse pnpm's cache but may fetch missing public registry metadata or dependencies for their isolated consumers.
A frozen workspace install does not guarantee the metadata needed to resolve a standalone consumer is cached.
Dependency installation scripts are disabled for isolated SDK consumers, and the checks remove their own temporary packages after success or failure

### Offline network isolation

The default SDK checks cover the socket transport through the SDK's own gateway tests and check that the built SDK lets the process exit naturally. Oxlint rules and the AST check in [network-isolation.mjs](/projects/scripts/network-isolation.mjs) keep direct network imports and global `fetch`/`WebSocket` access inside the [transport seam](/projects/sdk/src/internal/transport/)

No offline test can reach a Fluxer host. The SDK, example, packaging, website, release tooling and contribution suites load [a guard](/projects/scripts/no-fluxer-network.mjs) that refuses such a request before it connects and fails the test even when the code under test catches the error. The live test commands, which talk to Fluxer on purpose, don't load it. Child processes a test starts don't inherit it unless the test passes it on

### Public API parity and shape baselines

The public-client contract compares every paired default/native surface, including clients, returned handles, namespaces and helper values, with one strict [type comparator](/projects/sdk/tests/contract/fixtures/public-client-parity/compare.ts) after normalizing the default signal option, local lookups and result wrappers. Explicit exceptions cover API-specific callback and lifetime contracts.
It also checks member names, direct runtime keys and paired comments. A mutation fixture runs the same comparator and verifies that a dropped optional option, a dropped result field and a dropped parameter fail.
The [binder check](/projects/sdk/tests/types/binding-parity.ts) uses the same comparator for members derived from the operation table.
It does not establish behavioral parity, assess comment accuracy, or cover every standalone client or type-only export

The [semantic baseline](/projects/sdk/tests/contract/conformance-fields-shapes.snapshot.txt) records, for both public entry points, every Client, OAuthClient and WebhookClient member and namespace operation read from source, with operation signatures, union variants, field types, optionality and nullability.
The [baseline test](/projects/sdk/tests/contract/conformance-fields-inventory.test.ts) also requires each options type that both entry points export under one name to match apart from the default API's optional `signal`.
After reviewing an intentional public shape change, update the baseline from the SDK directory with `pnpm exec vitest run tests/contract/conformance-fields-inventory.test.ts -u` and review the generated diff.
The [runtime export inventory](/projects/sdk/tests/contract/module-conformance-registry.js) checks the exact value exports of each public entry point, from source and from the packed package

### Upstream and local performance benchmarks

Use [Compatibility reviews](/docs/COMPATIBILITY.md) for a requested review of Fluxer's source history or the compiler toolchain, beyond the automatic drift checks

The upstream guild-feature check pins one current Fluxer commit per run and fails on changed values or unrecognized source structure.
It detects source changes but does not verify hosted behavior. The live feature-toggle check verifies changes and restoration against the hosted service

Run `pnpm --filter @neontechspace/fluxerly test:rest:queue` to compare JSON queue-byte budgets through both built APIs.
The benchmark uses isolated processes and controlled HTTP responses. It varies only the public `rest.queuedJsonMaxBytes` client option.
It reports rejection, timeout, latency and process-memory observations. It does not measure hosted service limits or select a default automatically

After building the SDK, run `pnpm --filter @neontechspace/fluxerly exec node tests/perf/performance-logging.js` for logging-overhead measurements, or `pnpm --filter @neontechspace/fluxerly exec node tests/perf/performance-local.js` for cold import/client lifecycle, cache-workload, full-cache shutdown and retention measurements.
Both are opt-in, use controlled responses without credentials and emit JSON Lines with input hashes, environment, raw samples and descriptive summaries.
Run them serially without concurrent builds or test workers. The optional `--smoke` flag checks harness correctness with reduced work, not performance.
These measurements are local evidence, not hosted throughput claims or mandatory CI speed thresholds

## Updating the Fluxer pin

The [repository pin](/projects/release/upstream/manifest.json) tracks Fluxer's upstream surface:

- **Tracked inputs:** OpenAPI document, gateway documentation folder, parameterized rate-limit buckets, cited source files (`sourceFacts`), recursive Git-tree hashed source folders (`sourceTrees`, covering the Gleam and Rust gateway, schemas, constants, limits, errors and `voice`) and top-level/package folder names (`folders`, flagging new voice-related folder names for review without counting as drift)
- **Keying and citation check:** Enum names, bit flags and parameters are keyed by value or name, with experiment-gated additions labeled. A [release test](/projects/release/tests/upstream.test.js) checks that `sourceFacts` or `sourceTrees` covers cited gateway, schema, constants, limits, errors and voice note files. It also checks the webhook, message send and mention services because mention rules can change without changing the schema

After reviewing an upstream commit range (see [Compatibility reviews](/docs/COMPATIBILITY.md)), update the pin from [projects/](/projects/) in order:

1. Run `node release/upstream.js --update <commit>` to record the reviewed commit and `endpointDocs` SHA-256 digests in [manifest.json](/projects/release/upstream/manifest.json), keep [fluxer-pin.ts](/projects/sdk/src/internal/fluxer-pin.ts) in lockstep, persist the shared SHA-256 cache under `projects/release/.cache/upstream/sha256/`, sync [fluxer-contract-sources.json](/projects/sdk/tests/contract/fixtures/fluxer-contract-sources.json) and regenerate all four derived artifacts in one command: [REST route types](/projects/sdk/src/rest-routes.ts) (applying [rest-routes-corrections.json](/projects/sdk/scripts/rest-routes-corrections.json)), [openapi-examples.json](/projects/sdk/tests/contract/fixtures/openapi-examples.json), [gateway-docs.json](/projects/sdk/tests/contract/fixtures/gateway-docs.json) (verifying `endpointDocs` hashes and [gateway-docs-scopes.json](/projects/sdk/tests/contract/fixtures/gateway-docs-scopes.json)) and [gateway-payloads.ts](/projects/sdk/src/gateway-payloads.ts) (applying [gateway-types-corrections.json](/projects/sdk/scripts/gateway-types-corrections.json)).
   Pass `--manifest-only` to skip regeneration, or run `node sdk/scripts/rest-routes.js`, `node sdk/scripts/openapi-examples.js`, `node sdk/scripts/gateway-docs.js`, `node sdk/scripts/gateway-types.js` or `node sdk/scripts/fluxer-parity.mjs --sync` individually when updating corrections or fixtures
2. Run `pnpm --filter @neontechspace/fluxerly build` and `pnpm --filter fluxerly-docs generate` to refresh the website endpoint map. The [website pin test](/projects/web/tests/fluxer-pin.test.ts) reads the generated map directly
3. Run `pnpm parity:check` and `pnpm check:parity` to verify [rest-routes.test.ts](/projects/sdk/tests/contract/rest-routes.test.ts), [gateway-types.test.ts](/projects/sdk/tests/contract/gateway-types.test.ts), [openapi-conformance.test.ts](/projects/sdk/tests/contract/openapi-conformance.test.ts) (fixing SDK decoding or recording an upstream-evidenced [server fact](/projects/sdk/tests/contract/fixtures/openapi-server-facts.json)) and [gateway-docs.test.ts](/projects/sdk/tests/contract/gateway-docs.test.ts) (so every documented field of each handled dispatch is exposed or listed with a reason in [gateway-docs-ledger.json](/projects/sdk/tests/contract/fixtures/gateway-docs-ledger.json))
   The route check also compares the group DM recipient limits with [the SDK validator](/projects/sdk/src/internal/group-dm.ts). When either bound changes, review how the server counts the creator and test both clients against the new limits
4. Run `pnpm check` from [projects/](/projects/), and refresh [gateway captures](/projects/sdk/tests/live/README.md#gateway-captures) when hosted payload shapes changed

### Automated upstream drift workflow

- Schedule and baseline: [Upstream drift](/.github/workflows/upstream-drift.yml) runs Monday, Wednesday and Friday with `--baseline <file> --record <file> --comment <file> --overview <file>`. It compares against the last recorded observation only while the repository pin is unchanged, and falls back to the repository pin whenever the pin moved or the observation is missing or invalid
- Shared cache: Upstream files are stored by Git object ID under ignored `projects/release/.cache/upstream/` (alongside `sha256/` copies seeded on `--update`), downloaded only when a fresh listing names an uncached ID, and reused by both fixture generators, the endpoint map, REST route generation and upstream contract checks. The workflow retains the folder for 90 days as the `upstream-source` artifact and restores from it when the Actions cache expires
- Issues and run status: Moving the pin closes open bot-authored "Fluxer upstream changes to review" issues from older pins. Watched document changes, commits touching watched paths (for review, not proof of bot impact) or new voice-related folders update the current pin's issue or open a new one. The issue text covers everything since the pin and is renewed on every run, while each comment lists only what was new on its day. A red run means the check itself broke, never that Fluxer changed, and observations are saved only after posting so failed runs repeat their report

## Adding a public SDK method

1. Implement the shared Effect operation in the matching module under [projects/sdk/src/internal/](/projects/sdk/src/internal/), define public types and domain errors in its public resource module under `projects/sdk/src/`, and register any new error or log codes in [code-catalogue.ts](/projects/sdk/src/internal/code-catalogue.ts)
2. Add the member once to the [operation table](/projects/sdk/src/internal/binding/operations.ts) and declare identically documented signatures on the paired interfaces in [src/api/default/](/projects/sdk/src/api/default/) and [src/api/effect/](/projects/sdk/src/api/effect/), re-exporting any new public types or errors from [index.ts](/projects/sdk/src/index.ts) and [effect.ts](/projects/sdk/src/effect.ts)
3. Add behavioral tests for both default and Effect APIs (covering validation, failures, cancellation and cleanup) under [projects/sdk/tests/](/projects/sdk/tests/), plus compile-time checks under `tests/types/` where narrowing or parity matters
4. Update the [semantic baseline](/projects/sdk/tests/contract/conformance-fields-shapes.snapshot.txt) (`pnpm exec vitest run tests/contract/conformance-fields-inventory.test.ts -u` from `projects/sdk/`), update [module-conformance-registry.js](/projects/sdk/tests/contract/module-conformance-registry.js) when top-level value exports change, and verify against the [public API documentation gate](/docs/DOCUMENTATION.md#public-api-documentation-completion-gate)
5. Run `pnpm verify:changed` during work, then `pnpm check` from [projects/](/projects/), add a Changeset with `pnpm changeset` for caller-visible changes, and run the affected live categories with `test:live:all -- --changed` when hosted behavior changed

## Live sandbox checks

Opt-in checks against the designated Fluxer sandbox are excluded from `pnpm check` and CI.
The [live check guide](/projects/sdk/tests/live/README.md) covers their setup, authorization levels, outside effects and recovery after a failed run

## Release and documentation operations

- **Release and docs guides:** Use [releasing](/docs/RELEASING.md) for registry verification, manual workflow inputs and external setup, and [documentation maintenance](/docs/DOCUMENTATION.md) for generated reference ownership, published versions and deployment. Release preparation stages the SDK through [package preparation](/projects/sdk/scripts/packages.js) under the [registry publication contract](/docs/RELEASING.md#registry-publication-contract)
- **CI Node and pnpm setup:** Every workflow job that runs Node (including through the job summary action) installs Node and pnpm with the pinned upstream `pnpm/setup` action from [projects/](/projects/) (reading `projects/.node-version`) with no separate `setup-node` step, so no workflow script runs on the runner image's Node. JavaScript actions such as checkout still run on the runner's bundled Node, and the action installs locked dependencies unless a dependency-free job disables it
- **Node.js compatibility:** SDK consumer checks, release preparation and published installs cover the minimum of each maintained LTS line. A [workflow test](/.github/tests/workflows.test.mjs) compares these versions with `engines.node` in the [SDK manifest](/projects/sdk/package.json)
- **Job run summaries:** Each job's run summary lists its checks, results and next action. Its `checks` input names listed steps, `results` expands a `check.mjs` step into one row per check, `details`, `next`, `failure`, `command` and `reproduce` add the rest, and a [workflow test](/projects/release/tests/summary.test.js) keeps those step IDs real
- **Action pinning:** Action references use full commit SHAs, and a new SHA must be on the repository's Actions allowlist before a workflow can run, as described in [technology choices](/docs/TECHNOLOGY.md#shared-development-tooling)
