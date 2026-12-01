/**
 * Vitest setup for shared-reset worker threads that run stateful but resettable tests under isolate: false
 *
 * Captures baseline references for host globals, the default Effect Clock and process.env once at worker startup.
 * After each test, restores fake timers, global stubs, environment stubs and spies, then fails closed if any tracked
 * reference or environment variable drifted from the worker baseline
 */
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import { afterEach, TestRunner, vi } from "vitest"

const stateKey = Symbol.for("fluxerly.resetGlobals")
// Vitest updates VITEST_WORKER_ID when a reused isolate: false worker thread starts another test file
const runnerManagedEnvKeys = new Set(["VITEST_WORKER_ID"])

export interface GlobalRuntime {
    readonly globals: {
        readonly fetch: unknown
        readonly WebSocket: unknown
        readonly setTimeout: unknown
        readonly clearTimeout: unknown
        readonly setInterval: unknown
        readonly clearInterval: unknown
        readonly Date: { readonly now: unknown }
        readonly performance: { readonly now: unknown }
        readonly Math: { readonly random: unknown }
        readonly console: {
            readonly log: unknown
            readonly info: unknown
            readonly warn: unknown
            readonly error: unknown
            readonly debug: unknown
        }
    }
    readonly process: {
        readonly env: Readonly<Record<string, string | undefined>>
        readonly hrtime: { readonly bigint: unknown }
        readonly stdout: { readonly write: unknown }
        readonly stderr: { readonly write: unknown }
    }
    readonly clock: {
        readonly monotonicTimeNanosUnsafe: unknown
        readonly currentTimeMillisUnsafe: unknown
        readonly sleep: unknown
    }
}

export interface GlobalBaseline {
    readonly refs: ReadonlyMap<string, unknown>
    readonly env: ReadonlyMap<string, string | undefined>
}

function hostRuntime(): GlobalRuntime {
    return {
        globals: globalThis,
        process,
        clock: Effect.runSync(Clock.Clock),
    }
}

function snapshotRefs(runtime: GlobalRuntime): Map<string, unknown> {
    return new Map<string, unknown>([
        ["globalThis.fetch", runtime.globals.fetch],
        ["globalThis.WebSocket", runtime.globals.WebSocket],
        ["globalThis.setTimeout", runtime.globals.setTimeout],
        ["globalThis.clearTimeout", runtime.globals.clearTimeout],
        ["globalThis.setInterval", runtime.globals.setInterval],
        ["globalThis.clearInterval", runtime.globals.clearInterval],
        ["globalThis.Date", runtime.globals.Date],
        ["Date.now", runtime.globals.Date.now],
        ["globalThis.performance", runtime.globals.performance],
        ["performance.now", runtime.globals.performance.now],
        ["Math.random", runtime.globals.Math.random],
        ["process.hrtime.bigint", runtime.process.hrtime.bigint],
        ["process.stdout.write", runtime.process.stdout.write],
        ["process.stderr.write", runtime.process.stderr.write],
        ["console.log", runtime.globals.console.log],
        ["console.info", runtime.globals.console.info],
        ["console.warn", runtime.globals.console.warn],
        ["console.error", runtime.globals.console.error],
        ["console.debug", runtime.globals.console.debug],
        ["Clock.monotonicTimeNanosUnsafe", runtime.clock.monotonicTimeNanosUnsafe],
        ["Clock.currentTimeMillisUnsafe", runtime.clock.currentTimeMillisUnsafe],
        ["Clock.sleep", runtime.clock.sleep],
    ])
}

/** Snapshot every tracked global reference and every process.env key-value entry */
export function captureGlobalBaseline(runtime: GlobalRuntime = hostRuntime()): GlobalBaseline {
    const env = new Map<string, string | undefined>()
    for (const [key, value] of Object.entries(runtime.process.env)) {
        if (!runnerManagedEnvKeys.has(key)) env.set(key, value)
    }
    return { refs: snapshotRefs(runtime), env }
}

/** Capture the worker baseline once per worker thread so non-isolated Vitest runs keep the original references */
export function installGlobalBaseline(): GlobalBaseline {
    const globals = globalThis as Record<PropertyKey, unknown>
    const existing = globals[stateKey] as GlobalBaseline | undefined
    if (existing !== undefined) return existing
    const baseline = captureGlobalBaseline()
    globals[stateKey] = baseline
    return baseline
}

/** Return the list of leaked global references and process.env keys compared with the captured baseline */
export function findLeakedGlobals(baseline: GlobalBaseline, runtime: GlobalRuntime = hostRuntime()): string[] {
    const leaked: string[] = []
    const currentRefs = snapshotRefs(runtime)
    for (const [name, expected] of baseline.refs) {
        if (!Object.is(currentRefs.get(name), expected)) leaked.push(name)
    }

    const currentEnv = runtime.process.env
    const seenKeys = new Set<string>()
    for (const [key, expected] of baseline.env) {
        seenKeys.add(key)
        if (!Object.hasOwn(currentEnv, key)) {
            leaked.push(`process.env.${key} (deleted)`)
        } else if (currentEnv[key] !== expected) {
            leaked.push(`process.env.${key} (changed)`)
        }
    }
    for (const key of Object.keys(currentEnv)) {
        if (!seenKeys.has(key) && !runnerManagedEnvKeys.has(key)) leaked.push(`process.env.${key} (added)`)
    }
    return leaked
}

/** Throw a fail-closed error when any tracked global reference or process.env entry differs from the baseline */
export function assertCleanGlobals(baseline: GlobalBaseline, runtime: GlobalRuntime = hostRuntime()): void {
    const leaked = findLeakedGlobals(baseline, runtime)
    if (leaked.length > 0) {
        throw new Error(
            `Shared-reset worker detected leaked global state after test: ${leaked.join(", ")}. Restore it or move the test to sdk-isolated`,
        )
    }
}

/** Reset timers, global stubs, environment stubs and spies, then assert that no tracked state leaked */
export function resetAndVerifyGlobals(baseline: GlobalBaseline, runtime: GlobalRuntime = hostRuntime()): void {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    assertCleanGlobals(baseline, runtime)
}

const baseline = installGlobalBaseline()

if (TestRunner.getCurrentTest() === undefined) {
    afterEach(() => {
        resetAndVerifyGlobals(baseline)
    })
}
