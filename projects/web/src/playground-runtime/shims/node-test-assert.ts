// Browser shims for node:assert/strict and node:test so testing guide snippets execute cleanly in the offline playground
import { inspect } from "./node-util.ts"

class AssertionError extends Error {
    readonly actual: unknown
    readonly expected: unknown
    readonly operator: string

    constructor(message: string, actual: unknown, expected: unknown, operator: string) {
        super(message)
        this.name = "AssertionError"
        this.actual = actual
        this.expected = expected
        this.operator = operator
    }
}

function isDeepStrictEqual(left: unknown, right: unknown, seen = new WeakMap<object, object>()): boolean {
    if (Object.is(left, right)) return true
    if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) return false
    if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false
    if (seen.get(left) === right) return true
    seen.set(left, right)

    if (left instanceof Date && right instanceof Date) return Object.is(left.getTime(), right.getTime())
    if (left instanceof RegExp && right instanceof RegExp) return left.source === right.source && left.flags === right.flags
    if (Array.isArray(left) && Array.isArray(right)) {
        if (left.length !== right.length) return false
        for (let index = 0; index < left.length; index++) {
            if (!isDeepStrictEqual(left[index], right[index], seen)) return false
        }
        return true
    }
    if (ArrayBuffer.isView(left) && ArrayBuffer.isView(right)) {
        const a = new Uint8Array(left.buffer, left.byteOffset, left.byteLength)
        const b = new Uint8Array(right.buffer, right.byteOffset, right.byteLength)
        if (a.length !== b.length) return false
        for (let index = 0; index < a.length; index++) {
            if (a[index] !== b[index]) return false
        }
        return true
    }
    if (left instanceof Set && right instanceof Set) {
        if (left.size !== right.size) return false
        for (const item of left) {
            if (!right.has(item)) return false
        }
        return true
    }
    if (left instanceof Map && right instanceof Map) {
        if (left.size !== right.size) return false
        for (const [key, value] of left) {
            if (!right.has(key) || !isDeepStrictEqual(value, right.get(key), seen)) return false
        }
        return true
    }

    const leftKeys = Object.keys(left as Record<string, unknown>)
    const rightKeys = Object.keys(right as Record<string, unknown>)
    if (leftKeys.length !== rightKeys.length) return false
    for (const key of leftKeys) {
        if (!Object.hasOwn(right, key)) return false
        if (!isDeepStrictEqual((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key], seen)) return false
    }
    return true
}

function formatErrorMessage(message: string | Error | undefined, fallback: string): string {
    if (message instanceof Error) return message.message
    return typeof message === "string" && message.length > 0 ? message : fallback
}

function matchesExpectedError(error: unknown, expected: unknown): boolean {
    if (expected === undefined) return true
    if (expected instanceof RegExp) {
        const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        return expected.test(text)
    }
    if (typeof expected === "function") {
        if (error instanceof (expected as new (...args: unknown[]) => unknown)) return true
        try {
            return Boolean((expected as (err: unknown) => unknown)(error))
        } catch {
            return false
        }
    }
    if (typeof expected === "object" && expected !== null && typeof error === "object" && error !== null) {
        for (const [key, value] of Object.entries(expected as Record<string, unknown>)) {
            const actual = (error as Record<string, unknown>)[key]
            if (value instanceof RegExp) {
                if (typeof actual !== "string" || !value.test(actual)) return false
            } else if (!isDeepStrictEqual(actual, value)) {
                return false
            }
        }
        return true
    }
    return false
}

function ok(value: unknown, message?: string | Error): asserts value {
    if (!value) {
        throw new AssertionError(formatErrorMessage(message, `Expected truthy value, got ${inspect(value)}`), value, true, "==")
    }
}

function equal(actual: unknown, expected: unknown, message?: string | Error): void {
    if (!Object.is(actual, expected)) {
        throw new AssertionError(
            formatErrorMessage(message, `Expected ${inspect(actual)} to strictly equal ${inspect(expected)}`),
            actual,
            expected,
            "strictEqual",
        )
    }
}

function notEqual(actual: unknown, expected: unknown, message?: string | Error): void {
    if (Object.is(actual, expected)) {
        throw new AssertionError(
            formatErrorMessage(message, `Expected ${inspect(actual)} not to strictly equal ${inspect(expected)}`),
            actual,
            expected,
            "notStrictEqual",
        )
    }
}

function deepEqual(actual: unknown, expected: unknown, message?: string | Error): void {
    if (!isDeepStrictEqual(actual, expected)) {
        throw new AssertionError(
            formatErrorMessage(message, `Expected ${inspect(actual)} to deep-equal ${inspect(expected)}`),
            actual,
            expected,
            "deepStrictEqual",
        )
    }
}

function notDeepEqual(actual: unknown, expected: unknown, message?: string | Error): void {
    if (isDeepStrictEqual(actual, expected)) {
        throw new AssertionError(
            formatErrorMessage(message, `Expected ${inspect(actual)} not to deep-equal ${inspect(expected)}`),
            actual,
            expected,
            "notDeepStrictEqual",
        )
    }
}

function match(value: string, pattern: RegExp, message?: string | Error): void {
    if (typeof value !== "string" || !pattern.test(value)) {
        throw new AssertionError(
            formatErrorMessage(message, `Expected ${inspect(value)} to match ${pattern}`),
            value,
            pattern,
            "match",
        )
    }
}

function doesNotMatch(value: string, pattern: RegExp, message?: string | Error): void {
    if (typeof value === "string" && pattern.test(value)) {
        throw new AssertionError(
            formatErrorMessage(message, `Expected ${inspect(value)} not to match ${pattern}`),
            value,
            pattern,
            "doesNotMatch",
        )
    }
}

function throws(fn: () => unknown, expected?: unknown, message?: string | Error): void {
    let thrown = false
    let caught: unknown
    try {
        fn()
    } catch (error) {
        thrown = true
        caught = error
    }
    if (!thrown) throw new AssertionError(formatErrorMessage(message, "Missing expected exception"), undefined, expected, "throws")
    if (!matchesExpectedError(caught, expected)) {
        throw new AssertionError(
            formatErrorMessage(message, `Thrown error did not match expectation: ${inspect(caught)}`),
            caught,
            expected,
            "throws",
        )
    }
}

async function rejects(input: Promise<unknown> | (() => Promise<unknown>), expected?: unknown, message?: string | Error): Promise<void> {
    let rejected = false
    let caught: unknown
    try {
        await (typeof input === "function" ? input() : input)
    } catch (error) {
        rejected = true
        caught = error
    }
    if (!rejected) throw new AssertionError(formatErrorMessage(message, "Missing expected rejection"), undefined, expected, "rejects")
    if (!matchesExpectedError(caught, expected)) {
        throw new AssertionError(
            formatErrorMessage(message, `Rejected error did not match expectation: ${inspect(caught)}`),
            caught,
            expected,
            "rejects",
        )
    }
}

function fail(message?: string | Error): never {
    throw new AssertionError(formatErrorMessage(message, "Assertion failed"), undefined, undefined, "fail")
}

const strictAssertFn = Object.assign(ok, {
    AssertionError,
    ok,
    equal,
    notEqual,
    strictEqual: equal,
    notStrictEqual: notEqual,
    deepEqual,
    notDeepEqual,
    deepStrictEqual: deepEqual,
    notDeepStrictEqual: notDeepEqual,
    match,
    doesNotMatch,
    throws,
    rejects,
    fail,
})

export const nodeAssertStrictModule = Object.freeze({
    default: strictAssertFn,
    AssertionError,
    ok,
    equal,
    notEqual,
    strictEqual: equal,
    notStrictEqual: notEqual,
    deepEqual,
    notDeepEqual,
    deepStrictEqual: deepEqual,
    notDeepStrictEqual: notDeepEqual,
    match,
    doesNotMatch,
    throws,
    rejects,
    fail,
})

interface TestContext {
    after(fn: (context: TestContext) => unknown): void
}

interface RegisteredTest {
    readonly name: string
    readonly fn: (context: TestContext) => unknown
}

// Node waits for after hooks even on failure. If both fail, the test's own error takes precedence
async function runTest(fn: RegisteredTest["fn"]) {
    const hooks: RegisteredTest["fn"][] = []
    const context: TestContext = { after(hook) { hooks.push(hook) } }
    const failures: unknown[] = []
    try {
        await fn(context)
    } catch (error) {
        failures.push(error)
    }
    try {
        for (const hook of hooks) await hook(context)
    } catch (error) {
        failures.push(error)
    }
    if (failures.length) throw failures[0]
}

export function createNodeTestRunner(log: (level: "log" | "error", text: string) => void) {
    const queue: RegisteredTest[] = []
    const test = (name: string, fn: RegisteredTest["fn"]): Promise<void> => {
        queue.push({ name, fn })
        return Promise.resolve()
    }
    return {
        module: Object.freeze({ test, default: test }),
        count: () => queue.length,
        async runAll(): Promise<number> {
            let passed = 0
            for (const entry of queue) {
                const started = performance.now()
                try {
                    await runTest(entry.fn)
                    const elapsed = Math.round((performance.now() - started) * 10) / 10
                    log("log", `PASS ${entry.name} (${elapsed} ms)`)
                    passed += 1
                } catch (error) {
                    const detail = error instanceof Error ? error.message : String(error)
                    log("error", `FAIL ${entry.name}: ${detail}`)
                    throw error
                }
            }
            return passed
        },
    }
}
