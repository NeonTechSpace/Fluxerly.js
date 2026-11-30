import { Cause, Effect, Exit } from "effect"
import { afterEach, expect, test, vi } from "vitest"
import type { GatewayBotInfo } from "../../src/gateway.js"
import { modes, setup as setupClient, type Mode } from "../support/both-apis.js"
import { waitUntil } from "../support/clock.js"
import { stubFetchWithHostedDiscovery } from "../support/hosted-discovery.js"
import { settle, typedResult } from "../support/settle.js"

afterEach(() => vi.unstubAllGlobals())

const wire = (extra: Record<string, unknown> = {}) => ({
    url: "wss://gateway.fluxer.app",
    shards: 2,
    session_start_limit: {
        total: 1000,
        remaining: 999,
        reset_after: 14_400_000,
        max_concurrency: 1,
    },
    ...extra,
})

async function setup(mode: Mode) {
    const client = await setupClient(mode, { token: "fixture" })
    return {
        client,
        fetchBot: async (options?: {
            timeoutMs?: number
            signal?: AbortSignal
            [key: string]: unknown
        }): Promise<GatewayBotInfo> => {
            if (mode === "default") return settle(client.gateway.fetchBot(options))
            const { signal, ...request } = options ?? {}
            const result = await Effect.runPromise(
                typedResult(client.gateway.fetchBot(request as never) as Effect.Effect<unknown, unknown>),
                signal ? { signal } : undefined,
            )
            if (result._tag === "Failure") throw result.failure
            return result.success as GatewayBotInfo
        },
    }
}

test.each(modes)("%s fetches fresh frozen bot gateway info without caching", async (mode) => {
    const calls: { path: string; method: string; authorization: string | null }[] = []
    let shards = 2
    stubFetchWithHostedDiscovery(async (url: string, init: RequestInit) => {
        calls.push({
            path: new URL(url).pathname,
            method: init.method ?? "GET",
            authorization: new Headers(init.headers).get("authorization"),
        })
        return Response.json(wire({ shards: shards++ }))
    })
    const api = await setup(mode)

    const first = await api.fetchBot()
    const second = await api.fetchBot()
    expect(first).toEqual({
        url: "wss://gateway.fluxer.app",
        shards: 2,
        sessionStartLimit: {
            total: 1000,
            remaining: 999,
            resetAfterMs: 14_400_000,
            maxConcurrency: 1,
        },
    })
    expect(second.shards).toBe(3)
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.sessionStartLimit)).toBe(true)
    expect(calls).toEqual([
        { path: "/api/v1/gateway/bot", method: "GET", authorization: "Bot fixture" },
        { path: "/api/v1/gateway/bot", method: "GET", authorization: "Bot fixture" },
    ])
})

test.each(modes)("%s validates gateway bot response fields", async (mode) => {
    const api = await setup(mode)
    let response: unknown = wire({ url: "ws://127.0.0.1:8080/gateway" })
    stubFetchWithHostedDiscovery(async () => Response.json(response))

    await expect(api.fetchBot()).resolves.toMatchObject({ url: "ws://127.0.0.1:8080/gateway" })

    const invalidCases: [string, unknown][] = [
        ["url", wire({ url: "" })],
        ["url", wire({ url: "https://gateway.fluxer.app" })],
        ["url", wire({ url: "wss://user:pass@gateway.fluxer.app" })],
        ["shards", wire({ shards: 0 })],
        ["shards", wire({ shards: 1.5 })],
        ["session_start_limit", wire({ session_start_limit: null })],
        ["session_start_limit.total", wire({ session_start_limit: { ...wire().session_start_limit, total: -1 } })],
        [
            "session_start_limit.remaining",
            wire({ session_start_limit: { ...wire().session_start_limit, remaining: "999" } }),
        ],
        [
            "session_start_limit.reset_after",
            wire({ session_start_limit: { ...wire().session_start_limit, reset_after: -5 } }),
        ],
        [
            "session_start_limit.max_concurrency",
            wire({ session_start_limit: { ...wire().session_start_limit, max_concurrency: 0 } }),
        ],
    ]
    for (const [field, malformed] of invalidCases) {
        response = malformed
        await expect(api.fetchBot()).rejects.toMatchObject({
            _tag: "GatewayOperationError",
            operation: "gateway.fetchBot",
            reason: "response",
            outcome: "unknown",
            details: expect.objectContaining({ responseField: field }),
        })
    }
})

test.each(modes)(
    "%s retries transient gateway bot failures and classifies rejections without leaking bodies",
    async (mode) => {
        const api = await setup(mode)
        let attempts = 0
        stubFetchWithHostedDiscovery(async () => {
            attempts += 1
            return attempts === 1 ? new Response("temporary", { status: 503 }) : Response.json(wire())
        })
        await expect(api.fetchBot()).resolves.toMatchObject({ shards: 2 })
        expect(attempts).toBe(2)

        stubFetchWithHostedDiscovery(async () => Response.json({ message: "private-upstream-body" }, { status: 401 }))
        let failure: unknown
        try {
            await api.fetchBot()
        } catch (error) {
            failure = error
        }
        expect(failure).toMatchObject({
            _tag: "GatewayOperationError",
            operation: "gateway.fetchBot",
            reason: "rejected",
            outcome: "rejected",
            status: 401,
        })
        expect(JSON.stringify(failure)).not.toContain("private-upstream-body")
    },
)

test.each(modes)("%s rejects invalid options, supports cancellation and fails cleanly when closed", async (mode) => {
    const api = await setup(mode)
    const fetch = vi.fn()
    stubFetchWithHostedDiscovery(fetch)
    await expect(api.fetchBot({ timeoutMs: 0 })).rejects.toMatchObject({
        _tag: "GatewayOperationError",
        operation: "gateway.fetchBot",
        reason: "input",
        outcome: "notDispatched",
    })
    await expect(api.fetchBot({ unknown: true } as never)).rejects.toMatchObject({
        _tag: "GatewayOperationError",
        operation: "gateway.fetchBot",
        reason: "input",
        outcome: "notDispatched",
    })
    expect(fetch).not.toHaveBeenCalled()

    let started = false
    stubFetchWithHostedDiscovery(
        (_url: string, init: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
                started = true
                init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
            }),
    )
    const controller = new AbortController()
    if (mode === "default") {
        const pending = api.fetchBot({ signal: controller.signal })
        await waitUntil(() => started, { message: "The request did not start" })
        controller.abort()
        await expect(pending).rejects.toMatchObject({ _tag: "CancelledError" })
    } else {
        const pending = Effect.runPromiseExit(api.client.gateway.fetchBot() as Effect.Effect<unknown, unknown>, {
            signal: controller.signal,
        })
        await waitUntil(() => started, { message: "The request did not start" })
        controller.abort()
        const exit = await pending
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    }

    await settle(api.client.shutdown())
    await expect(api.fetchBot()).rejects.toMatchObject({
        _tag: "ClientClosedError",
    })
})
