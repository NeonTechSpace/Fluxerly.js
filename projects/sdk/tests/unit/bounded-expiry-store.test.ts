import { Effect, Exit, Scope } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { expect, test } from "vitest"
import {
    bigIntJsonByteLength,
    BoundedExpiryStore,
    emptyCacheDiagnostic,
    jsonByteLength,
} from "../../src/internal/bounded-expiry-store.js"
import { maximumTimerMs } from "../../src/internal/clock.js"
import { makeLogicalScheduler } from "../../src/internal/logical-scheduler.js"

const runWithTestClock = <A>(effect: Effect.Effect<A>) =>
    Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())))

test("BoundedExpiryStore enforces maxSize with true LRU promotion and non-promoting reads", () => {
    const events: string[] = []
    let now = 0
    const store = new BoundedExpiryStore<string, { readonly id: string }>({
        owner: "unit test cache",
        maxSize: 2,
        now: () => now,
        onSet: (key) => events.push(`set:${key}`),
        onEvict: (key) => events.push(`evict:${key}`),
        onDelete: (key) => events.push(`delete:${key}`),
    })

    expect(store.set("a", { id: "a" })).toBe(true)
    expect(store.set("b", { id: "b" })).toBe(true)
    // peek, peekRaw and entries do not promote "a"
    expect(store.peek("a")).toEqual({ id: "a" })
    expect(store.peekRaw("a")).toEqual({ id: "a" })
    expect(store.entries().map((item) => item.id)).toEqual(["a", "b"])
    // get promotes "a" to MRU, so "b" becomes LRU
    expect(store.get("a")).toEqual({ id: "a" })
    expect(store.entries().map((item) => item.id)).toEqual(["b", "a"])

    // Adding "c" evicts LRU "b"
    expect(store.set("c", { id: "c" })).toBe(true)
    expect(store.peek("b")).toBeUndefined()
    expect(store.entries().map((item) => item.id)).toEqual(["a", "c"])
    expect(store.diagnostics()).toEqual({
        configured: true,
        retainedEntries: 2,
        accountedBytes: 0,
        maxEntries: 2,
        maxBytes: null,
        hits: 1,
        misses: 0,
        evictions: { capacity: 1, expiry: 0 },
    })
    expect(events).toEqual(["set:a", "set:b", "evict:b", "set:c"])
    store.dispose()
})

test("BoundedExpiryStore evicts expired entries before live LRU entries and reports exact expiry vs capacity totals", () => {
    const events: string[] = []
    let now = 100
    const store = new BoundedExpiryStore<string, string>({
        owner: "unit test cache",
        maxSize: 2,
        maxAgeMs: 50,
        now: () => now,
        onSet: (key) => events.push(`set:${key}`),
        onEvict: (key) => events.push(`evict:${key}`),
        onExpire: (key) => events.push(`expire:${key}`),
    })

    store.set("a", "alpha", { maxAgeMs: 100 })
    store.set("b", "beta", { maxAgeMs: 20 })
    // Advance so "b" (the MRU entry) is expired while "a" (the LRU entry) is still live
    now = 125
    store.set("c", "gamma")

    expect(store.peek("a")).toBe("alpha")
    expect(store.peek("b")).toBeUndefined()
    expect(store.peek("c")).toBe("gamma")
    expect(store.diagnostics()).toMatchObject({
        retainedEntries: 2,
        evictions: { capacity: 0, expiry: 1 },
    })
    expect(events).toEqual(["set:a", "set:b", "expire:b", "set:c"])
    store.dispose()
})

test("BoundedExpiryStore enforces maxBytes, replacement semantics and failed-replacement deletion", () => {
    const events: string[] = []
    const store = new BoundedExpiryStore<string, { readonly v: string }>({
        owner: "unit test cache",
        maxSize: 5,
        maxBytes: 30,
        now: () => 0,
        sizeOf: jsonByteLength,
        onSet: (key) => events.push(`set:${key}`),
        onDelete: (key) => events.push(`delete:${key}`),
        onEvict: (key) => events.push(`evict:${key}`),
    })

    const small = { v: "1" }
    const smallBytes = jsonByteLength(small)
    expect(smallBytes).toBe(9)

    // Replacement reports one set without an intermediate delete
    expect(store.set("a", small)).toBe(true)
    expect(store.set("a", { v: "2" })).toBe(true)
    expect(store.accountedBytes).toBe(9)
    expect(events).toEqual(["set:a", "set:a"])

    // Replacing an existing entry with an oversized value or maxAgeMs: 0 deletes the old copy and returns false
    expect(store.set("a", { v: "x".repeat(40) })).toBe(false)
    expect(store.size).toBe(0)
    expect(store.accountedBytes).toBe(0)
    expect(events).toEqual(["set:a", "set:a", "delete:a"])

    expect(store.set("b", small)).toBe(true)
    expect(store.set("b", small, { maxAgeMs: 0 })).toBe(false)
    expect(store.size).toBe(0)
    expect(store.accountedBytes).toBe(0)
    expect(events).toEqual(["set:a", "set:a", "delete:a", "set:b", "delete:b"])

    // Byte capacity evicts LRU entries until the incoming value fits
    store.set("x", { v: "123456" })
    store.set("y", { v: "123456" })
    store.set("z", { v: "123456" })
    expect(store.entries().map((entry) => entry.v)).toEqual(["123456", "123456"])
    expect(store.accountedBytes).toBeLessThanOrEqual(30)
    expect(store.diagnostics().evictions.capacity).toBe(1)
    store.dispose()
})

test("BoundedExpiryStore supports predicate-filtered lookups, deleteWhere, touch and clear/dispose lifecycle", () => {
    const events: string[] = []
    let now = 0
    const store = new BoundedExpiryStore<string, { readonly group: string; readonly name: string }>({
        owner: "unit test cache",
        maxSize: 5,
        maxAgeMs: 100,
        now: () => now,
        onDelete: (key) => events.push(`delete:${key}`),
        onExpire: (key) => events.push(`expire:${key}`),
        onClear: (hadEntries) => events.push(`clear:${hadEntries}`),
    })

    store.set("1", { group: "g1", name: "one" })
    store.set("2", { group: "g2", name: "two" })
    store.set("3", { group: "g1", name: "three" })

    // Predicate mismatch does not expire or remove an entry, even when its TTL has elapsed
    now = 150
    expect(store.peek("1", (value) => value.group === "other")).toBeUndefined()
    expect(store.peekRaw("1")).toEqual({ group: "g1", name: "one" })
    expect(store.get("1", (value) => value.group === "g1")).toBeUndefined()
    expect(store.peekRaw("1")).toBeUndefined()
    expect(events).toEqual(["expire:1"])

    now = 0
    store.set("1", { group: "g1", name: "one" })
    expect(store.touch("2")).toBe(true)
    expect(store.touch("missing")).toBe(false)
    expect(store.delete("2", (value) => value.group === "wrong")).toBe(false)
    expect(store.deleteWhere((value) => value.group === "g1")).toBe(2)
    expect(store.size).toBe(1)

    store.recordHit()
    store.recordMiss()
    expect(store.diagnostics()).toMatchObject({ hits: 1, misses: 2, retainedEntries: 1 })

    expect(store.clear()).toBe(true)
    expect(store.clear()).toBe(false)
    store.set("4", { group: "g4", name: "four" })
    store.dispose()
    store.dispose()
    expect(store.set("5", { group: "g5", name: "five" })).toBe(false)
    expect(store.size).toBe(0)
    expect(events).toEqual(["expire:1", "delete:3", "delete:1", "clear:true", "clear:false", "clear:true"])
})

test("BoundedExpiryStore schedules a single next-expiry timer on LogicalScheduler, respects maximumTimerMs and cancels on dispose", async () => {
    await runWithTestClock(
        Effect.gen(function* () {
            const scope = Scope.makeUnsafe()
            const logical = yield* makeLogicalScheduler(scope)
            const expired: string[] = []
            const store = new BoundedExpiryStore<string, string>({
                owner: "logical unit store",
                maxSize: 5,
                now: () => logical.now(),
                logical,
                onExpire: (key) => expired.push(key),
            })

            // Entry with TTL > maximumTimerMs must re-arm without overflowing 32-bit timer delays
            const longTtl = maximumTimerMs + 500
            store.set("short", "s", { maxAgeMs: 100 })
            store.set("long", "l", { maxAgeMs: longTtl })

            yield* TestClock.adjust(99)
            expect(expired).toEqual([])
            expect(store.size).toBe(2)

            yield* TestClock.adjust(1)
            expect(expired).toEqual(["short"])
            expect(store.size).toBe(1)

            // Advancing by maximumTimerMs re-arms for the remaining 400 ms rather than expiring early
            yield* TestClock.adjust(maximumTimerMs)
            expect(expired).toEqual(["short"])
            expect(store.size).toBe(1)

            yield* TestClock.adjust(400)
            expect(expired).toEqual(["short", "long"])
            expect(store.size).toBe(0)

            // Dispose cancels an armed timer so later clock advances do not trigger onExpire
            store.set("cancelled", "c", { maxAgeMs: 50 })
            store.dispose()
            yield* TestClock.adjust(100)
            expect(expired).toEqual(["short", "long"])

            yield* Scope.close(scope, Exit.void)
        }),
    )
})

test("emptyCacheDiagnostic and bigIntJsonByteLength handle disabled caches and bigint fields", () => {
    expect(emptyCacheDiagnostic()).toEqual({
        configured: false,
        retainedEntries: 0,
        accountedBytes: 0,
        maxEntries: null,
        maxBytes: null,
        hits: 0,
        misses: 0,
        evictions: { capacity: 0, expiry: 0 },
    })
    expect(bigIntJsonByteLength({ permissions: 123n })).toBe(Buffer.byteLength('{"permissions":"123"}'))
})

test("structural byte estimators match Buffer.byteLength(JSON.stringify(...)) across edge cases", () => {
    const referenceJson = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "")
    const referenceBigInt = (value: unknown) =>
        Buffer.byteLength(
            JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item)) ?? "",
        )

    // Build a deeply nested value past the inline recursion limit (> 64) to exercise fallback parity
    let deep: Record<string, unknown> = { leaf: "ok", count: 7 }
    for (let index = 0; index < 70; index += 1) deep = { child: deep }

    const sparse: unknown[] = []
    sparse[0] = "first"
    sparse[3] = "fourth"

    const jsonValues: readonly unknown[] = [
        null,
        true,
        false,
        0,
        -0,
        1,
        -1,
        9,
        10,
        99,
        100,
        999_999_999_999,
        Number.MAX_SAFE_INTEGER,
        Number.MIN_SAFE_INTEGER,
        3.1415926535,
        1e25,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        "",
        "plain ascii 1234567890",
        'quotes " and backslash \\ and escapes \b\f\n\r\t',
        "\u0000\u0007\u001f",
        "café € 😀 🏳️‍🌈",
        "\ud800",
        "\udfff",
        "a\ud800b\udfffc",
        [],
        [1, "two", true, null, undefined, () => undefined, Symbol("x")],
        sparse,
        {},
        {
            id: "123456789012345678",
            content: 'hello 😀 "world"\nline 2',
            omitted: undefined,
            fn: () => undefined,
            sym: Symbol("ignored"),
            nested: { a: [1, 2, 3], empty: {}, flags: 0, pinned: false, editedAt: null },
            'key\nwith"€': "value",
        },
        new Date("2026-01-02T03:04:05.678Z"),
        { toJSON: () => ({ custom: "serialized", count: 42 }) },
        new String("boxed"),
        new Number(123),
        new Boolean(false),
        deep,
    ]
    for (const value of jsonValues) {
        expect(jsonByteLength(value)).toBe(referenceJson(value))
        expect(bigIntJsonByteLength(value)).toBe(referenceBigInt(value))
    }

    const bigIntValues: readonly unknown[] = [
        0n,
        1n,
        -1n,
        9n,
        10n,
        9_007_199_254_740_993n,
        18_446_744_073_709_551_615n,
        -170_141_183_460_469_231_731_687_303_715_884_105_728n,
        { permissions: 1n << 60n, allow: 0n, deny: 8n, roles: [1n, 255n, -42n] },
    ]
    for (const value of bigIntValues) expect(bigIntJsonByteLength(value)).toBe(referenceBigInt(value))
})

test("BoundedExpiryStore.deleteKeys removes matching keys and onSet receives the replaced value", () => {
    const sets: [string, string, string | undefined][] = []
    const deleted: string[] = []
    const store = new BoundedExpiryStore<string, { readonly group: string; readonly label: string }>({
        owner: "deleteKeys test",
        maxSize: 10,
        now: () => 0,
        onSet: (key, value, previous) => sets.push([key, value.label, previous?.label]),
        onDelete: (key) => deleted.push(key),
    })

    store.set("a", { group: "1", label: "first" })
    store.set("a", { group: "2", label: "replaced" })
    store.set("b", { group: "1", label: "second" })
    store.set("c", { group: "1", label: "third" })

    expect(sets).toEqual([
        ["a", "first", undefined],
        ["a", "replaced", "first"],
        ["b", "second", undefined],
        ["c", "third", undefined],
    ])
    expect(store.deleteKeys(["a", "b", "missing"], (value) => value.group === "1")).toBe(1)
    expect(deleted).toEqual(["b"])
    expect(store.peekRaw("a")?.group).toBe("2")
    expect(store.peekRaw("b")).toBeUndefined()
    expect(store.peekRaw("c")?.group).toBe("1")
    store.dispose()
})
