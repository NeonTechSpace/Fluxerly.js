import { basename } from "node:path"
import { BaseSequencer, type TestSpecification } from "vitest/node"
import { vitestWorkerCounts } from "../scripts/concurrency.mjs"

// Local runs scale dynamically from availableParallelism() (gentle on 2 to 4 cores, capped near 65% CPU on multi-core)
// CI runners use every thread. VITEST_MAX_WORKERS and FLUXERLY_MAX_CONCURRENCY override the limit
const { unit: workers, processes: processWorkers } = vitestWorkerCounts()

// The examples' tests use node:test, as a bot project's own tests do, and run in the test:examples script
const baseExclude = ["**/node_modules/**", "**/.git/**", "examples/**"]

// These files start child processes, touch process-wide parent supervisor streams, or run in forked workers alongside
// the built SDK. Pure non-spawning unit tests and mock-only supervisor child tests run in worker threads without fork
// overhead
const processTests = [
    "tests/client/crash-file.test.ts",
    "tests/client/supervisor/supervisor-account-limits.test.ts",
    "tests/client/supervisor/supervisor-child-failures.test.ts",
    "tests/client/supervisor/supervisor-child-options.test.ts",
    "tests/client/supervisor/supervisor-ipc.test.ts",
    "tests/client/supervisor/supervisor-output.test.ts",
    "tests/client/supervisor/supervisor-public.test.ts",
    "tests/client/supervisor/supervisor-reasons.test.ts",
    "tests/client/supervisor/supervisor-scaling.test.ts",
    "tests/client/supervisor/supervisor-spawn.test.ts",
    "tests/client/supervisor/supervisor-watchdog-and-restarts.test.ts",
    "tests/client/supervisor/supervisor.test.ts",
    "tests/client/transport-process.test.ts",
    "tests/live/**/*.test.{ts,js}",
    "tests/resources/cache/resource-cache-runtime.test.ts",
    "tests/resources/pagination/pagination-runtime.test.ts",
    "tests/perf/**/*.test.ts",
    "tests/unit/cli-process.test.ts",
    "tests/unit/init-command.test.ts",
    "tests/unit/starter-project.test.ts",
    "tests/unit/triage-command.test.ts",
]

// Pure unit, resource, contract and live-helper tests with no module mocks, global stubs, fake timers or global spies.
// They share a module graph per worker thread under isolate: false, while new or stateful tests default to sdk-isolated.
// Guarded by tests/unit/vitest-isolation-policy.test.ts
const sharedTests = [
    "tests/client/define-bot.test.ts",
    "tests/client/gateway-close-classification.test.ts",
    "tests/client/gateway-close-matrix.expect.test.ts",
    "tests/client/gateway-internal-queue.test.ts",
    "tests/client/gateway-parity.test.ts",
    "tests/client/new-surface-integration.test.ts",
    "tests/client/rate-limits-model.test.ts",
    "tests/client/rest-error-facts.test.ts",
    "tests/client/sharding/sharding-cache.test.ts",
    "tests/client/sharding/sharding-collectors.test.ts",
    "tests/client/sharding/sharding-plan.test.ts",
    "tests/client/sharding/sharding-presence.test.ts",
    "tests/client/sharding/sharding-requests.test.ts",
    "tests/client/shutdown-cleanup-logging.test.ts",
    "tests/client/shutdown-registration-race.test.ts",
    "tests/client/supervisor/supervisor-option-validation.test.ts",
    "tests/client/wire-fuzz.test.ts",
    "tests/contract/conformance-fields-inventory.test.ts",
    "tests/contract/gateway-captures.test.ts",
    "tests/contract/gateway-docs.test.ts",
    "tests/contract/gateway-types.test.ts",
    "tests/contract/module-conformance.test.ts",
    "tests/contract/openapi-conformance.test.ts",
    "tests/contract/rest-routes.test.ts",
    "tests/events/command-subscription-reports.test.ts",
    "tests/events/dropped-by-event.test.ts",
    "tests/events/event-accounting.test.ts",
    "tests/events/event-source-property.test.ts",
    "tests/events/fair-eviction.test.ts",
    "tests/events/middleware-synchronous-failures.test.ts",
    "tests/events/on-many.test.ts",
    "tests/events/partition-ready-commands.test.ts",
    "tests/events/partition-ready-lifecycle.test.ts",
    "tests/events/partition.test.ts",
    "tests/events/previous-snapshots.test.ts",
    "tests/events/raw-gateway-events.test.ts",
    "tests/live/attachment-refresh.test.js",
    "tests/live/capture-filter.test.js",
    "tests/live/channel-fixture.test.ts",
    "tests/live/connection-diagnostics.test.js",
    "tests/live/consumer-role-fixture.test.ts",
    "tests/live/deadlines.test.js",
    "tests/live/gateway-scrub.test.js",
    "tests/live/member-request-pacing.test.js",
    "tests/live/member-window.test.js",
    "tests/live/message-recovery.test.js",
    "tests/live/moderation-fixture.test.ts",
    "tests/live/pace-calibration.test.js",
    "tests/live/reaction-fixture.test.js",
    "tests/live/upload-diagnostics.test.js",
    "tests/live/voice-note-audio.test.js",
    "tests/logging/aggregate-errors.test.ts",
    "tests/logging/collector-records.test.ts",
    "tests/logging/failure-catalogue.test.ts",
    "tests/logging/handler-rejections.test.ts",
    "tests/logging/payload-masking.test.ts",
    "tests/resources/cache/cache-linearizability.test.ts",
    "tests/resources/cache/cache-snapshot-property.test.ts",
    "tests/resources/cache/dispatch-member.test.ts",
    "tests/resources/cache/selective-and-partial.test.ts",
    "tests/resources/channels/announcement-channels.test.ts",
    "tests/resources/channels/announcement-follow.test.ts",
    "tests/resources/channels/channel-cache.test.ts",
    "tests/resources/channels/channel-shapes.test.ts",
    "tests/resources/channels/channel-write-threads.test.ts",
    "tests/resources/channels/forum-channels.test.ts",
    "tests/resources/commands/command-groups.test.ts",
    "tests/resources/commands/command-reply-text.test.ts",
    "tests/resources/guilds/cached-role-list-and-self.test.ts",
    "tests/resources/guilds/guild-fields.test.ts",
    "tests/resources/guilds/guild-verification.test.ts",
    "tests/resources/guilds/role-list-cache.test.ts",
    "tests/resources/instance/badges.test.ts",
    "tests/resources/lone-surrogates.test.ts",
    "tests/resources/members/member-update-projections.test.ts",
    "tests/resources/members/timeout-state.test.ts",
    "tests/resources/messages/attachment-undefined-fields.test.ts",
    "tests/resources/messages/message-context-references.test.ts",
    "tests/resources/messages/message-crosspost.test.ts",
    "tests/resources/messages/message-fields-decoder.test.ts",
    "tests/resources/messages/message-threads.test.ts",
    "tests/resources/oauth/oauth-parity.test.ts",
    "tests/resources/page-order.test.ts",
    "tests/resources/response-field-paths.test.ts",
    "tests/resources/threads/archived-threads.test.ts",
    "tests/resources/threads/forum-posts.test.ts",
    "tests/resources/threads/post-data.test.ts",
    "tests/resources/threads/thread-members.test.ts",
    "tests/resources/threads/threads.test.ts",
    "tests/resources/users/get-self.test.ts",
    "tests/resources/users/user-cache.test.ts",
    "tests/resources/webhooks/webhook-kinds.test.ts",
    "tests/support/live-results.test.js",
    "tests/support/owned-resources.test.ts",
    "tests/support/settle.test.ts",
    "tests/testing/bot-command-rejections.test.ts",
    "tests/testing/fixtures.test.ts",
    "tests/testing/test-bot.test.ts",
    "tests/testing/test-clock.test.ts",
    "tests/testing/test-layer.test.ts",
    "tests/testing/test-world.test.ts",
    "tests/unit/agents-section.test.ts",
    "tests/unit/api-examples.test.ts",
    "tests/unit/bounded-expiry-store.test.ts",
    "tests/unit/cache-snapshot.test.ts",
    "tests/unit/cli-agent-tools.test.ts",
    "tests/unit/cli-theme.test.ts",
    "tests/unit/decode.test.ts",
    "tests/unit/doctor-command.test.ts",
    "tests/unit/effect-failures.test.ts",
    "tests/unit/field-rules.test.ts",
    "tests/unit/format-duration.test.ts",
    "tests/unit/gateway-frames.test.ts",
    "tests/unit/gateway-op28-and-op14.test.ts",
    "tests/unit/imports.test.ts",
    "tests/unit/message-wording.test.ts",
    "tests/unit/or-throw.test.ts",
    "tests/unit/parity-flags-search-limits.test.ts",
    "tests/unit/permission-requirements.test.ts",
    "tests/unit/request-options.test.ts",
    "tests/unit/response-json.test.ts",
    "tests/unit/singleflight.test.ts",
    "tests/unit/stages-and-drift.test.ts",
    "tests/unit/support-built-sdk.test.ts",
    "tests/unit/voice-signaling-and-cache.test.ts",
    "tests/unit/voice-waveform.test.ts",
    "tests/unit/voice-workflow-property.test.ts",
]

// Unit tests that only use resettable stubs, spies and fake timers with zero module mocks, server binds, process hooks
// or direct global mutations. They share a worker thread under isolate: false and run tests/support/reset-globals.ts
// after every test to fail closed on any leaked state. Guarded by tests/unit/vitest-isolation-policy.test.ts
const sharedResetTests = [
    "tests/client/command-invocation-observations.test.ts",
    "tests/client/gateway-bot.test.ts",
    "tests/client/gateway-pacer-property.test.ts",
    "tests/client/global-rate-limits.test.ts",
    "tests/client/rate-limit-buckets.test.ts",
    "tests/client/rate-limit-holds.test.ts",
    "tests/client/read-retries.test.ts",
    "tests/client/rest-call.test.ts",
    "tests/client/rest-classify-matrix.expect.test.ts",
    "tests/client/rest-options.test.ts",
    "tests/client/rest-rejection-guidance.test.ts",
    "tests/client/rest-request.test.ts",
    "tests/client/restored-session-fallback.test.ts",
    "tests/client/scheduled-tasks.test.ts",
    "tests/client/session-start-burst.test.ts",
    "tests/client/shutdown-drain.test.ts",
    "tests/client/stream-signal-cleanup.test.ts",
    "tests/events/observability-and-delivery.test.ts",
    "tests/events/partition-ready.test.ts",
    "tests/events/thread-events.test.ts",
    "tests/logging/diagnostics.test.ts",
    "tests/logging/logging-configure.test.ts",
    "tests/logging/masking-surfaces.test.ts",
    "tests/logging/observer.test.ts",
    "tests/logging/other-failures.test.ts",
    "tests/logging/rejection-identity.test.ts",
    "tests/resources/application/applications.test.ts",
    "tests/resources/assets/account-banner.test.ts",
    "tests/resources/assets/assets.test.ts",
    "tests/resources/attachments/attachment-delete.test.ts",
    "tests/resources/attachments/attachment-refresh.test.ts",
    "tests/resources/attachments/refresh-on-expiry.test.ts",
    "tests/resources/audit-logs/audit-logs.test.ts",
    "tests/resources/audit-logs/audit-pagination.test.ts",
    "tests/resources/cache/cache-lookups.test.ts",
    "tests/resources/commands/command-arguments.test.ts",
    "tests/resources/commands/command-registration-errors.test.ts",
    "tests/resources/discovery/discovery.test.ts",
    "tests/resources/empty-strings.test.ts",
    "tests/resources/expressions/expressions.test.ts",
    "tests/resources/guilds/guild-lifecycle.test.ts",
    "tests/resources/guilds/guild-settings-cache.test.ts",
    "tests/resources/guilds/guild-settings.test.ts",
    "tests/resources/guilds/vanity-url.test.ts",
    "tests/resources/input-single-read.test.ts",
    "tests/resources/instance/instance.test.ts",
    "tests/resources/instance/service-prefixes.test.ts",
    "tests/resources/invites/invites.test.ts",
    "tests/resources/members/member-nickname.test.ts",
    "tests/resources/members/member-profile.test.ts",
    "tests/resources/members/member-role-set.test.ts",
    "tests/resources/members/member-search-pagination.test.ts",
    "tests/resources/members/member-search.test.ts",
    "tests/resources/members/voice.test.ts",
    "tests/resources/messages/cleanup-progress-errors.test.ts",
    "tests/resources/messages/delete-own-messages.test.ts",
    "tests/resources/messages/message-batch-delete.test.ts",
    "tests/resources/messages/message-cleanup.test.ts",
    "tests/resources/messages/message-features.test.ts",
    "tests/resources/messages/message-input-single-read.test.ts",
    "tests/resources/messages/message-request-cancellation.test.ts",
    "tests/resources/messages/message-search-pagination.test.ts",
    "tests/resources/messages/message-search.test.ts",
    "tests/resources/messages/message-shorthand.test.ts",
    "tests/resources/messages/message-tts.test.ts",
    "tests/resources/messages/reaction-confirm.test.ts",
    "tests/resources/messages/reaction-pages.test.ts",
    "tests/resources/messages/reply-validation.test.js",
    "tests/resources/messages/send-transport-cause.test.ts",
    "tests/resources/null-and-trimmed-text.test.ts",
    "tests/resources/oauth/oauth-error-facts.test.ts",
    "tests/resources/oauth/oauth-input-boundaries.test.ts",
    "tests/resources/oauth/oauth-request.test.ts",
    "tests/resources/padded-ids.test.ts",
    "tests/resources/pagination/pagination.test.ts",
    "tests/resources/permissions/permissions.test.ts",
    "tests/resources/roles/role-hierarchy.test.ts",
    "tests/resources/trimmed-fields.test.ts",
    "tests/resources/unsupported-keys.test.ts",
    "tests/resources/url-hosts.test.ts",
    "tests/resources/users/user-profiles.test.ts",
    "tests/resources/webhooks/webhook-forward-empty-body.test.ts",
    "tests/resources/webhooks/webhook-threads.test.ts",
    "tests/testing/effect-interruption.test.ts",
    "tests/unit/api-errors.test.ts",
    "tests/unit/builders.test.ts",
    "tests/unit/gateway-zstd-and-byte-split.test.ts",
    "tests/unit/helpers.test.ts",
    "tests/unit/input-validation.test.ts",
    "tests/unit/operation-signals.test.ts",
    "tests/unit/request-body-limits.test.ts",
    "tests/unit/text-validation.test.ts",
    "tests/unit/transfer-source.test.ts",
    "tests/unit/user-cache-races.test.ts",
    "tests/unit/vitest-isolation-policy.test.ts",
    "tests/unit/webhook-url.test.ts",
]

// Known slow compiler, property, fuzz and heavy suite files run ahead of smaller files so cold runs avoid long tails
const slowEntries = [
    "masking-surfaces.test.ts",
    "typecheck-complexity.test.ts",
    "agent-docs-snippets.test.ts",
    "guilds.test.ts",
    "tests/resources/voice/voice.test.ts",
    "gateway-receive.test.ts",
    "attachments.test.ts",
    "command-guards.test.ts",
    "commands.test.ts",
    "message-cache.test.ts",
    "reactions.test.ts",
    "expressions.test.ts",
    "after-parse-guards.test.ts",
    "request-body-limits.test.ts",
    "effect-interruption.test.ts",
    "gateway-docs.test.ts",
    "conformance-fields-inventory.test.ts",
    "wire-fuzz.test.ts",
    "chaos-simulation.test.ts",
    "rate-limits-model.test.ts",
    "cache-linearizability.test.ts",
    "event-source-property.test.ts",
    "gateway-pacer-property.test.ts",
    "oauth.test.ts",
    "users.test.ts",
]

const slowBasenamePriority = new Map<string, number>()
const slowSuffixPriority = new Map<string, number>()
for (const [index, entry] of slowEntries.entries()) {
    if (entry.includes("/")) slowSuffixPriority.set(entry, index)
    else slowBasenamePriority.set(entry, index)
}

// Launch the heaviest isolated files alongside the start of sdk-shared-reset while keeping each non-isolated project
// contiguous so Vitest reuses shared worker threads across every file in sdk-shared-reset and sdk
const headStartIsolatedBasenames = new Set([
    "typecheck-complexity.test.ts",
    "agent-docs-snippets.test.ts",
    "guilds.test.ts",
    "gateway-receive.test.ts",
    "attachments.test.ts",
])
const headStartIsolatedSuffixes = ["tests/resources/voice/voice.test.ts"]

function normalizedModuleId(spec: TestSpecification): string {
    return spec.moduleId.replaceAll("\\", "/")
}

function slowRank(spec: TestSpecification): number {
    const normalized = normalizedModuleId(spec)
    for (const [suffix, rank] of slowSuffixPriority) {
        if (normalized.endsWith(`/${suffix}`) || normalized === suffix) return rank
    }
    return slowBasenamePriority.get(basename(normalized)) ?? Number.POSITIVE_INFINITY
}

function isHeadStartIsolated(spec: TestSpecification): boolean {
    const normalized = normalizedModuleId(spec)
    if (headStartIsolatedBasenames.has(basename(normalized))) return true
    return headStartIsolatedSuffixes.some((suffix) => normalized.endsWith(`/${suffix}`) || normalized === suffix)
}

export class SlowestFirstSequencer extends BaseSequencer {
    override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
        if (this.ctx.config.sequence.shuffle) return super.sort(files)
        const ordered = await super.sort(files)
        const baseIndex = new Map<TestSpecification, number>(ordered.map((spec, index) => [spec, index]))
        const bucketOf = (spec: TestSpecification): number => {
            if (spec.project.name === "sdk-isolated" && isHeadStartIsolated(spec)) return 0
            if (spec.project.name === "sdk-shared-reset") return 1
            if (spec.project.name === "sdk") return 2
            if (spec.project.name === "sdk-isolated") return 3
            return 4
        }
        return [...ordered].sort((a, b) => {
            const groupDiff = a.project.config.sequence.groupOrder - b.project.config.sequence.groupOrder
            if (groupDiff !== 0) return groupDiff
            const bucketA = bucketOf(a)
            const bucketB = bucketOf(b)
            if (bucketA !== bucketB) return bucketA - bucketB
            if (bucketA === 4 && a.project.name !== b.project.name) {
                return a.project.name < b.project.name ? -1 : 1
            }
            const rankA = slowRank(a)
            const rankB = slowRank(b)
            if (rankA !== rankB) return rankA - rankB
            return (baseIndex.get(a) ?? 0) - (baseIndex.get(b) ?? 0)
        })
    }
}

// A job summary holds one Vitest report per run, so each names the tests it ran. --project picks among the stages below
const stages: Record<string, string> = {
    sdk: "unit tests",
    "sdk-shared-reset": "unit tests",
    "sdk-isolated": "unit tests",
    processes: "process tests",
}
const selected = process.argv.flatMap((argument, index, all) => {
    if (argument === "--project") return all[index + 1] ?? []
    return argument.startsWith("--project=") ? argument.slice("--project=".length) : []
})
const testSet =
    selected.length > 0
        ? [...new Set(selected.map((name) => stages[name] ?? name))].join(" and ")
        : "unit and process tests"
const shuffleRequested = process.argv.some(
    (argument) =>
        argument === "--sequence.shuffle" ||
        argument === "--sequence.shuffle=true" ||
        argument === "--sequence.shuffle.files" ||
        argument === "--sequence.shuffle.files=true",
)

export default {
    ssr: {
        resolve: {
            conditions: ["fluxerly-source", "node", "development|production"],
        },
    },
    test: {
        // Outside GitHub Actions, leave reporters unset so Vitest uses its built-in default/agent reporter instead of []
        ...(process.env.GITHUB_ACTIONS === "true"
            ? {
                  reporters: [
                      "default",
                      ["github-actions", { jobSummary: { title: `SDK ${testSet}: Vitest results` } }],
                  ],
              }
            : {}),
        maxWorkers: workers,
        // Hang guards that end a stuck test or hook, never a measure of speed, so a slow or busy machine can't fail a test.
        // A vi.waitFor poll without its own timeout ends with this one too, through tests/support/wait-deadline.ts. A test
        // whose subject is timing uses a controlled clock instead
        testTimeout: 60_000,
        hookTimeout: 60_000,
        exclude: baseExclude,
        // Leave sequencer unset when CLI shuffling is requested so Vitest activates RandomSequencer for file order
        ...(shuffleRequested ? {} : { sequence: { sequencer: SlowestFirstSequencer } }),
        // SDK log output is captured per test and printed only when that test fails. A vi.waitFor poll without its own
        // timeout is bounded by the test timeout instead of Vitest's one-second default. No test may reach a Fluxer host
        setupFiles: [
            "tests/support/quiet-output.ts",
            "tests/support/wait-deadline.ts",
            "tests/support/no-fluxer-network.ts",
        ],
        projects: [
            {
                extends: true,
                test: {
                    name: "sdk",
                    // Pure unit, resource and live-helper tests share the Vite module graph per worker thread without
                    // per-file re-imports
                    pool: "threads",
                    isolate: false,
                    include: sharedTests,
                },
            },
            {
                extends: true,
                test: {
                    name: "sdk-shared-reset",
                    // Resettable stub, spy and fake-timer tests share worker threads and verify clean globals after each test
                    pool: "threads",
                    isolate: false,
                    setupFiles: ["./tests/support/reset-globals.ts"],
                    include: sharedResetTests,
                },
            },
            {
                extends: true,
                test: {
                    name: "sdk-isolated",
                    // Stateful unit tests and newly added test files stay strictly isolated in worker threads
                    pool: "threads",
                    isolate: true,
                    exclude: [...baseExclude, ...processTests, ...sharedTests, ...sharedResetTests],
                },
            },
            {
                extends: true,
                test: {
                    name: "processes",
                    pool: "forks",
                    isolate: true,
                    include: processTests,
                    exclude: [...baseExclude, ...sharedTests, ...sharedResetTests],
                    maxWorkers: processWorkers,
                    // Worker limits differ from the first stage, so Vitest requires a separate group
                    sequence: { groupOrder: 1 },
                },
            },
        ],
    },
}
