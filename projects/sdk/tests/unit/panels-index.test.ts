import * as Effect from "effect/Effect"
import { err, ok } from "neverthrow"
import { describe, expect, test } from "vitest"
import { ApplicationError, CancelledError, ConfigurationError } from "../../src/errors.js"
import { createPanelIndex, type PanelIndexEntry } from "../../src/panels.js"

const guildId = "100"
const message = { guildId, channelId: "200", id: "300" }
const other = { ...message, id: "301" }
const panel = { ...message, value: 42 }

describe("createPanelIndex", () => {
    test("matches all three IDs and caches both hits and misses, including an empty list", async () => {
        let now = 0
        const reads: string[] = []
        const index = createPanelIndex({
            guildId,
            now: () => now,
            ttlMs: 10,
            load: (id) => {
                reads.push(id)
                return reads.length === 1 ? [panel] : []
            },
        })
        expect(await index.lookup({ ...message, guildId: "101" })).toEqual(ok(undefined))
        expect(await index.lookup({ id: message.id, channelId: message.channelId })).toEqual(ok(undefined))
        expect(await index.lookup({ ...message, id: "" })).toEqual(err(expect.any(ConfigurationError)))
        expect(reads).toEqual([])
        expect(await index.lookup(other)).toEqual(ok(undefined))
        expect(await index.lookup(message)).toEqual(ok(42))
        expect(await index.lookup({ ...message, channelId: "201" })).toEqual(ok(undefined))
        now = 9
        expect(await index.lookup({ ...message, id: "302" })).toEqual(ok(undefined))
        expect(reads).toEqual([guildId])
        now = 10
        expect(await index.lookup(message)).toEqual(ok(undefined))
        expect(await index.lookup(other)).toEqual(ok(undefined))
        expect(reads).toEqual([guildId, guildId])
    })

    test("a publication is immediately visible but does not mark a partial list complete or extend older entries", async () => {
        let now = 0
        let reads = 0
        const index = createPanelIndex<number>({
            guildId,
            now: () => now,
            ttlMs: 10,
            load: () => (++reads === 1 ? [panel] : []),
        })
        index.remember(panel)
        expect(await index.lookup(message)).toEqual(ok(42))
        expect(reads).toBe(0)
        expect(await index.lookup(other)).toEqual(ok(undefined))
        now = 6
        index.remember({ ...other, value: 0 })
        expect(await index.lookup(other)).toEqual(ok(0))
        index.forget(other)
        expect(await index.lookup(other)).toEqual(ok(undefined))
        expect(reads).toBe(1)
        now = 10
        expect(await index.lookup(message)).toEqual(ok(undefined))
        expect(reads).toBe(2)
    })

    test("default and lazy Effect callers share one refresh and each match their own reaction", async () => {
        const pending = Promise.withResolvers<PanelIndexEntry<number>[]>()
        let reads = 0
        const index = createPanelIndex({
            guildId,
            load: () =>
                Effect.promise(() => {
                    reads++
                    return pending.promise
                }),
        })
        const cold = index.lookupEffect(message)
        expect(reads).toBe(0)
        const results = Promise.all([index.lookup(other), Effect.runPromise(cold), index.refresh()])
        pending.resolve([panel])
        expect(await results).toEqual([ok(undefined), 42, ok(true)])
        expect(reads).toBe(1)
    })

    test("remember and forget supersede a pending lookup even when the deleted panel was never cached", async () => {
        for (const change of ["remember", "forget"]) {
            const pending = Promise.withResolvers<PanelIndexEntry<number>[]>()
            const started = Promise.withResolvers<void>()
            const index = createPanelIndex({
                guildId,
                load: () => {
                    started.resolve()
                    return pending.promise
                },
            })
            const lookup = index.lookup(message)
            await started.promise
            const refresh = index.refresh()
            if (change === "remember") index.remember({ ...panel, value: 43 })
            else index.forget(message)
            pending.resolve([panel])
            expect(await refresh).toEqual(ok(false))
            expect(await lookup).toEqual(ok(change === "remember" ? 43 : undefined))
        }
    })

    test("reset allows an immediate replacement read and an older completion cannot restore stale panels", async () => {
        const old = Promise.withResolvers<PanelIndexEntry<number>[]>()
        const started = Promise.withResolvers<void>()
        let reads = 0
        const index = createPanelIndex({
            guildId,
            load: () => {
                if (++reads > 1) return [{ ...other, value: 7 }]
                started.resolve()
                return old.promise
            },
        })
        const first = index.lookup(message)
        await started.promise
        index.forget()
        expect(await index.lookup(other)).toEqual(ok(7))
        old.resolve([panel])
        expect(await first).toEqual(ok(undefined))
        expect(await index.lookup(other)).toEqual(ok(7))
        expect(await index.lookup(message)).toEqual(ok(undefined))
        expect(reads).toBe(2)
    })

    test("failed reads can retry and a failed forced refresh preserves the current list", async () => {
        const unavailable = new Error("offline")
        let reads = 0
        const index = createPanelIndex({
            guildId,
            load: () => {
                reads++
                if (reads === 1) return err(unavailable)
                if (reads === 2) return ok([panel])
                return Effect.fail(unavailable)
            },
        })
        const result = await index.lookup(message)
        expect(result.isErr() && result.error).toBeInstanceOf(ApplicationError)
        expect(result.isErr() && result.error.cause).toBe(unavailable)
        expect(await index.lookup(message)).toEqual(ok(42))
        const failed = await Effect.runPromise(Effect.flip(index.refreshEffect()))
        expect(failed).toBeInstanceOf(ApplicationError)
        expect(failed.cause).toBe(unavailable)
        expect(await index.lookup(other)).toEqual(ok(undefined))
        expect(reads).toBe(3)
    })

    test("interruption and rejection leave a cold list eligible for another read", async () => {
        let reads = 0
        const index = createPanelIndex({
            guildId,
            load: () => {
                reads++
                if (reads === 1) return Effect.interrupt
                if (reads === 2) return Promise.reject(new Error("offline"))
                return [panel]
            },
        })
        expect(await index.lookup(message)).toEqual(err(expect.any(CancelledError)))
        expect(await index.lookup(message)).toEqual(err(expect.any(ApplicationError)))
        expect(await Effect.runPromise(index.lookupEffect(message))).toBe(42)
    })

    test("invalid or oversized writes leave valid entries untouched and expired entries release capacity", async () => {
        const foreign = { ...panel, guildId: "101" }
        let now = 0
        let list = [panel, { ...other, value: 1 }]
        const index = createPanelIndex({ guildId, maxEntries: 1, ttlMs: 5, now: () => now, load: () => list })
        expect(() => createPanelIndex({ guildId, maxEntries: 0, load: () => [] })).toThrow(ConfigurationError)
        expect(() => createPanelIndex({ guildId, ttlMs: -1, load: () => [] })).toThrow(ConfigurationError)
        index.remember({ ...panel, value: 12 })
        expect(() => index.remember(foreign)).toThrow(ConfigurationError)
        expect(() => index.remember({ ...other, value: 13 })).toThrow(ConfigurationError)
        expect(() => index.forget(foreign)).toThrow(ConfigurationError)
        expect(await index.refresh()).toEqual(err(expect.any(ConfigurationError)))
        list = [foreign]
        expect(await index.refresh()).toEqual(err(expect.any(ConfigurationError)))
        expect(await index.lookup(message)).toEqual(ok(12))
        now = 5
        index.remember({ ...other, value: 13 })
        expect(await index.lookup(other)).toEqual(ok(13))
    })
})
