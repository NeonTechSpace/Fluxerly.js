import { vitestWorkerCounts } from "../scripts/concurrency.mjs"

// Local runs scale dynamically from availableParallelism() (gentle on 2 to 4 cores, capped near 65% CPU on multi-core)
// CI runners use every thread. VITEST_MAX_WORKERS and FLUXERLY_MAX_CONCURRENCY override the limit
const { unit: workers, processes: processWorkers } = vitestWorkerCounts()

// The examples' tests use node:test, as a bot project's own tests do, and run in the test:examples script
const baseExclude = ["**/node_modules/**", "**/.git/**", "examples/**"]

// These files start child processes or run in forked workers alongside the built SDK. Pure non-spawning unit tests in
// sharedTests are excluded from this stage so they run in worker threads without fork overhead
const processTests = [
    "tests/client/supervisor/**/*.test.ts",
    "tests/client/transport-process.test.ts",
    "tests/live/**/*.test.{ts,js}",
    "tests/resources/cache/resource-cache-runtime.test.ts",
    "tests/resources/pagination/pagination-runtime.test.ts",
    "tests/perf/**/*.test.ts",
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
    "tests/unit/agents-section.test.ts",
    "tests/unit/api-examples.test.ts",
    "tests/unit/bounded-expiry-store.test.ts",
    "tests/unit/cli-agent-tools.test.ts",
    "tests/unit/cli-theme.test.ts",
    "tests/unit/decode.test.ts",
    "tests/unit/doctor-command.test.ts",
    "tests/unit/effect-failures.test.ts",
    "tests/unit/field-rules.test.ts",
    "tests/unit/format-duration.test.ts",
    "tests/unit/gateway-frames.test.ts",
    "tests/unit/imports.test.ts",
    "tests/unit/message-wording.test.ts",
    "tests/unit/or-throw.test.ts",
    "tests/unit/permission-requirements.test.ts",
    "tests/unit/request-options.test.ts",
    "tests/unit/response-json.test.ts",
    "tests/unit/support-built-sdk.test.ts",
    "tests/unit/support-rest-server.test.ts",
    "tests/unit/vitest-isolation-policy.test.ts",
    "tests/unit/voice-waveform.test.ts",
]

// A job summary holds one Vitest report per run, so each names the tests it ran. --project picks among the stages below
const stages: Record<string, string> = {
    sdk: "unit tests",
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

export default {
    ssr: {
        resolve: {
            conditions: ["fluxerly-source", "node", "development|production"],
        },
    },
    test: {
        // Outside GitHub Actions, Vitest keeps its own reporter choice. The github-actions reporter writes the job summary
        reporters:
            process.env.GITHUB_ACTIONS === "true"
                ? ["default", ["github-actions", { jobSummary: { title: `SDK ${testSet}: Vitest results` } }]]
                : undefined,
        maxWorkers: workers,
        // Hang guards that end a stuck test or hook, never a measure of speed, so a slow or busy machine can't fail a test.
        // A vi.waitFor poll without its own timeout ends with this one too, through tests/support/wait-deadline.ts. A test
        // whose subject is timing uses a controlled clock instead
        testTimeout: 60_000,
        hookTimeout: 60_000,
        exclude: baseExclude,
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
                    // per-file re-imports. Running first lets long pure contract files overlap with sdk-isolated
                    pool: "threads",
                    isolate: false,
                    include: sharedTests,
                },
            },
            {
                extends: true,
                test: {
                    name: "sdk-isolated",
                    // Stateful unit tests stay strictly isolated in worker threads
                    pool: "threads",
                    isolate: true,
                    exclude: [...baseExclude, ...processTests, ...sharedTests],
                },
            },
            {
                extends: true,
                test: {
                    name: "processes",
                    pool: "forks",
                    isolate: true,
                    include: processTests,
                    exclude: [...baseExclude, ...sharedTests],
                    maxWorkers: processWorkers,
                    // Worker limits differ from the first stage, so Vitest requires a separate group
                    sequence: { groupOrder: 1 },
                },
            },
        ],
    },
}
