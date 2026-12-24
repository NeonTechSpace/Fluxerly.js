import { Effect, Exit, Scope, Stream } from "effect"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import { AuditLogActions, createClient, type AuditLogEntry, type AuditLogIterationQuery } from "../../../src/index.js"
import { createClient as createNative } from "../../../src/effect.js"
import { modes, type Mode } from "../../support/both-apis.js"
import { stubFetchWithHostedDiscovery } from "../../support/hosted-discovery.js"
import { settle } from "../../support/settle.js"

const response = (ids: string[]) =>
    Response.json({
        audit_log_entries: ids.map((id) => ({ id, action_type: 1, user_id: "40", target_id: "20" })),
        users: [],
        webhooks: [],
    })
afterEach(() => vi.unstubAllGlobals())
async function fixture(mode: Mode) {
    const scope = Scope.makeUnsafe()
    const defaultApi = mode === "default" ? createClient({ token: "fixture_only" }) : undefined
    const native =
        mode === "native"
            ? await Effect.runPromise(createNative({ token: "fixture_only" }).pipe(Scope.provide(scope)))
            : undefined
    const close = async () => {
        if (defaultApi) await defaultApi.shutdown()
        else await Effect.runPromise(native!.shutdown())
    }
    onTestFinished(async () => {
        await close()
        await Effect.runPromise(Scope.close(scope, Exit.void))
    })
    const requests: URL[] = []
    const control = {
        respond: async (url: URL, _init: RequestInit) => {
            const before = url.searchParams.get("before")
            const limit = Number(url.searchParams.get("limit"))
            return response((before === null ? ["13", "12"] : before === "12" ? ["11"] : []).slice(0, limit))
        },
    }
    stubFetchWithHostedDiscovery(async (url: string, init: RequestInit) => {
        const parsed = new URL(url)
        requests.push(parsed)
        expect(parsed.pathname).toBe("/api/v1/guilds/20/audit-logs")
        expect(init.method).toBe("GET")
        return control.respond(parsed, init)
    })
    const iterate = (query: AuditLogIterationQuery): AsyncIterable<unknown> => {
        if (native) return Stream.toAsyncIterable(native.auditLogs.iterate("20", query))
        return {
            async *[Symbol.asyncIterator]() {
                for await (const result of defaultApi!.auditLogs.iterate("20", query)) {
                    if (result.isErr()) throw result.error
                    yield result.value
                }
            },
        }
    }
    return { defaultApi, native, requests, control, iterate, close }
}
async function collect(input: AsyncIterable<unknown>) {
    const result: unknown[] = []
    for await (const item of input) result.push(item)
    return result
}

test.each(modes)("%s preserves audit filters and descending progress across short pages", async (mode) => {
    const api = await fixture(mode)
    const items = await collect(api.iterate({ userId: "40", actionType: 1, maxItems: 5, pageSize: 2 }))
    expect(items).toMatchObject([{ id: "13" }, { id: "12" }, { id: "11" }])
    expect(items.every(Object.isFrozen)).toBe(true)
    expect(api.requests.map((url) => url.searchParams.get("before"))).toEqual([null, "12", "11"])
    expect(
        api.requests.every(
            (url) => url.searchParams.get("user_id") === "40" && url.searchParams.get("action_type") === "1",
        ),
    ).toBe(true)
})

test.each(modes)("%s starts audit traversal lazily, copies filters and releases on early exit", async (mode) => {
    const api = await fixture(mode)
    const query = { userId: "40", maxItems: 3, pageSize: 2 }
    const iterable = api.iterate(query)
    expect(api.requests).toHaveLength(0)
    for await (const item of iterable) {
        expect(item).toMatchObject({ id: "13" })
        break
    }
    expect(api.requests).toHaveLength(1)
    api.requests.length = 0
    const iterator = iterable[Symbol.asyncIterator]()
    await iterator.next()
    query.userId = "41"
    await iterator.next()
    await iterator.next()
    expect((await iterator.next()).done).toBe(true)
    expect(api.requests.map((url) => url.searchParams.get("limit"))).toEqual(["2", "1"])
    expect(api.requests.every((url) => url.searchParams.get("user_id") === "40")).toBe(true)
})

test.each(modes)("%s reads inherited and non-enumerable audit cursors", async (mode) => {
    const api = await fixture(mode)
    class AuditQuery {
        readonly userId = "40"
        readonly maxItems = 1
        get before() {
            return "12"
        }
    }
    expect(await collect(api.iterate(new AuditQuery()))).toMatchObject([{ id: "11" }])
    expect(api.requests.map((url) => url.searchParams.get("before"))).toEqual(["12"])

    api.requests.length = 0
    const query = Object.defineProperty({ userId: "40", maxItems: 1 }, "before", { value: "12" })
    expect(await collect(api.iterate(query))).toMatchObject([{ id: "11" }])
    expect(api.requests.map((url) => url.searchParams.get("before"))).toEqual(["12"])
})

test.each(modes)("%s honors inherited and non-enumerable audit page caps", async (mode) => {
    const api = await fixture(mode)
    class AuditQuery {
        readonly userId = "40"
        readonly maxItems = 5
        get maxPages() {
            return 1
        }
    }
    await expect(collect(api.iterate(new AuditQuery()))).rejects.toMatchObject({ reason: "pageLimit" })
    expect(api.requests).toHaveLength(1)

    api.requests.length = 0
    const query = Object.defineProperty({ userId: "40", maxItems: 5 }, "maxPages", { value: 1 })
    await expect(collect(api.iterate(query))).rejects.toMatchObject({ reason: "pageLimit" })
    expect(api.requests).toHaveLength(1)
})

test.each(modes)("%s rejects invalid audit traversals before dispatch", async (mode) => {
    const api = await fixture(mode)
    class InvalidPageCapQuery {
        readonly userId = "40"
        readonly maxItems = 2
        get maxPages() {
            return 0
        }
    }
    for (const query of [
        { maxItems: 0 },
        { userId: "40", maxItems: 0 },
        { actionType: 1, maxItems: 2, pageSize: 101 },
        { userId: "40", maxItems: 2, after: "30" },
        { userId: "bad", maxItems: 2 },
        { actionType: -1, maxItems: 2 },
        { userId: "40", maxItems: 2, before: "bad" },
        new InvalidPageCapQuery(),
        Object.defineProperty({ userId: "40", maxItems: 2 }, "before", { value: "bad" }),
    ])
        await expect(collect(api.iterate(query as AuditLogIterationQuery))).rejects.toMatchObject({
            _tag: "PaginationError",
            reason: "input",
        })
    expect(api.requests).toHaveLength(0)
})

interface StoredLog {
    readonly id: bigint
    readonly action: number
    readonly channel?: string
    readonly count?: number
    /** Fluxer leaves records without a visible change out of a page */
    readonly hidden?: boolean
}

/** Fluxer's audit log reads, which merge neighboring message deletions when no filter is set
 * (fluxer_api/src/api/guild/services/GuildService.ts:334-385, GuildAuditLogService.ts:153-181 at dceea4e2)
 */
function auditServer(initial: readonly StoredLog[]) {
    let stored = [...initial]
    let nextId = 1_000_000n
    const list = (limit: number, before?: bigint, after?: bigint, action?: number) =>
        stored
            .filter(
                (log) =>
                    (before === undefined ? after === undefined || log.id > after : log.id < before) &&
                    (action === undefined || log.action === action),
            )
            .sort((a, b) => (a.id < b.id ? 1 : -1))
            .slice(0, limit)
    const merge = (logs: readonly StoredLog[]) => {
        const groups: StoredLog[][] = []
        for (const log of logs) {
            const last = groups.at(-1)
            const deletion = log.action === AuditLogActions.MessageDelete
            if (deletion && last?.[0]!.action === log.action && last[0]!.channel === log.channel) last.push(log)
            else groups.push([log])
        }
        return groups.map((group) => {
            if (group.length < 2) return group[0]!
            const merged: StoredLog = {
                id: nextId++,
                action: AuditLogActions.MessageBulkDelete,
                channel: group[0]!.channel!,
                count: group.length,
            }
            stored = [...stored.filter((log) => !group.includes(log)), merged]
            return merged
        })
    }
    return (url: URL) => {
        const number = (key: string) => {
            const value = url.searchParams.get(key)
            return value === null ? undefined : BigInt(value)
        }
        const limit = Number(url.searchParams.get("limit"))
        const after = number("after")
        const action = number("action_type")
        let before = number("before")
        let from = after
        const chunk = Math.min(limit * 2, 200)
        const size = after === undefined ? 200 : chunk
        const page: StoredLog[] = []
        let pending: StoredLog[] = []
        let exhausted = false
        while (page.length < limit) {
            if (pending.length < chunk && !exhausted) {
                const read = list(size, before, from, action === undefined ? undefined : Number(action))
                exhausted = read.length < size
                const last = read.at(-1)
                if (last && after !== undefined) from = last.id
                else if (last) before = last.id
                pending = pending.concat(read)
            }
            const logs = pending.splice(0, chunk)
            if (logs.length === 0) break
            for (const log of action === undefined ? merge(logs) : logs)
                if (page.length < limit && !log.hidden) page.push(log)
            if (logs.length < chunk) break
        }
        return Response.json({
            audit_log_entries: page.map((log) => ({
                id: log.id.toString(),
                action_type: log.action,
                user_id: "40",
                target_id: null,
                ...(log.channel === undefined
                    ? {}
                    : {
                          options: {
                              channel_id: log.channel,
                              ...(log.count === undefined ? {} : { count: log.count }),
                          },
                      }),
            })),
            users: [],
            webhooks: [],
        })
    }
}

/** A small deterministic generator, so a failing history can be run again from its seed */
function random(seed: number) {
    let state = seed
    return (below: number) => {
        state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
        return Math.floor((state / 2 ** 32) * below)
    }
}

const history = (seed: number): StoredLog[] => {
    const next = random(seed)
    return Array.from({ length: 1 + next(40) }, (_, index) => {
        const id = BigInt(1_000 - index)
        const kind = next(10)
        if (kind < 7) return { id, action: AuditLogActions.MessageDelete, channel: String(60 + next(2)) }
        return { id, action: AuditLogActions.GuildUpdate, ...(kind === 7 ? { hidden: true } : {}) }
    })
}

// Fails on the old code: A read without a filter was refused before any request
test.each(modes)("%s reads unfiltered pages in which Fluxer merged deletions", async (mode) => {
    const api = await fixture(mode)
    const client = (api.defaultApi ?? api.native)!
    const other = (logs: readonly StoredLog[]) =>
        logs.filter((log) => log.action === AuditLogActions.GuildUpdate && !log.hidden).map((log) => String(log.id))
    let merged = 0
    for (let seed = 1; seed <= 60; seed += 1) {
        const logs = history(seed)
        const next = random(seed + 1_000)
        const pageSize = 1 + next(6)

        api.control.respond = async (url) => auditServer(logs)(url)
        const cursor = String(1_000 - next(logs.length))
        for (const query of [
            undefined,
            { limit: pageSize },
            { limit: pageSize, before: cursor },
            { limit: pageSize, after: cursor },
        ]) {
            const page = (await settle(client.auditLogs.fetchPage("20", query) as never)) as {
                readonly entries: readonly AuditLogEntry[]
            }
            const ids = page.entries.map((entry) => entry.id)
            expect(new Set(ids).size, `seed ${seed}`).toBe(ids.length)
        }

        const respond = auditServer(logs)
        api.control.respond = async (url) => respond(url)
        const scanned = (await collect(api.iterate({ maxItems: 1_000, pageSize }))) as AuditLogEntry[]
        const ids = scanned.map((entry) => entry.id)
        expect(new Set(ids).size, `seed ${seed}`).toBe(ids.length)
        // Every record that Fluxer does not merge arrives once, newest first
        expect(
            scanned.filter((entry) => entry.actionType === AuditLogActions.GuildUpdate).map((entry) => entry.id),
            `seed ${seed}`,
        ).toEqual(other(logs))
        merged += scanned.filter((entry) => entry.actionType === AuditLogActions.MessageBulkDelete).length

        const filtered = auditServer(logs)
        api.control.respond = async (url) => filtered(url)
        const deletions = await collect(
            api.iterate({ maxItems: 1_000, pageSize, actionType: AuditLogActions.MessageDelete }),
        )
        expect(deletions).toHaveLength(logs.filter((log) => log.action === AuditLogActions.MessageDelete).length)
    }
    expect(merged).toBeGreaterThan(50)
})

test.each(modes)("%s still refuses unmerged records out of order without a filter", async (mode) => {
    const api = await fixture(mode)
    const client = (api.defaultApi ?? api.native)!
    api.control.respond = async () => response(["12", "13"])
    await expect(settle(client.auditLogs.fetchPage("20") as never)).rejects.toMatchObject({ reason: "response" })
})
