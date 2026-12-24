import { createHash } from "node:crypto"
import { createServer, Server as HttpServer } from "node:http"
import { createConnection, type AddressInfo } from "node:net"
import { afterEach, expect, test, vi } from "vitest"
import { ConfigurationError } from "../../src/errors.js"
import { createClient } from "../../src/index.js"
import { onCoordinatorUnavailable } from "../../src/internal/rest/http-coordinator.js"
import { restConfiguration } from "../../src/internal/rest/options.js"
import {
    createHttpRateLimitCoordinator,
    createRateLimitCoordinatorServer,
    type RateLimitCoordinator,
} from "../../src/rate-limit-coordinator.js"
import { hostedDiscoveryDocument } from "../support/hosted-discovery.js"
import { captureLogs } from "../support/log-capture.js"
import { fixtureHost } from "../support/loopback.js"
import { expectErr, settle } from "../support/settle.js"

const discoveryUrl = "https://fluxer.com/.well-known/fluxer"

afterEach(() => {
    vi.restoreAllMocks()
})

test("restConfiguration validates rateLimitCoordinator and coordinatorTimeoutMs and binds methods immutably", async () => {
    const missingAcquire = restConfiguration({ rateLimitCoordinator: { report: async () => {} } })
    expect(missingAcquire).toBeInstanceOf(ConfigurationError)
    expect((missingAcquire as ConfigurationError).field).toBe("rateLimitCoordinator")

    const missingReport = restConfiguration({ rateLimitCoordinator: { acquire: async () => ({ delayMs: 0 }) } })
    expect(missingReport).toBeInstanceOf(ConfigurationError)
    expect((missingReport as ConfigurationError).field).toBe("rateLimitCoordinator")

    for (const bad of [9, 30_001, 1.5, "250", Number.NaN]) {
        const result = restConfiguration({ coordinatorTimeoutMs: bad })
        expect(result).toBeInstanceOf(ConfigurationError)
        expect((result as ConfigurationError).field).toBe("coordinatorTimeoutMs")
    }

    let originalCalls = 0
    const mutable = {
        async acquire() {
            originalCalls += 1
            return { delayMs: 0 }
        },
        async report() {},
    }
    const valid = restConfiguration({ rateLimitCoordinator: mutable, coordinatorTimeoutMs: 500 })
    expect(valid).not.toBeInstanceOf(ConfigurationError)
    const config = valid as Exclude<typeof valid, ConfigurationError>
    expect(config.coordinatorTimeoutMs).toBe(500)
    // Mutating the caller object after validation does not change the bound coordinator
    mutable.acquire = async () => ({ delayMs: 9_999 })
    const grant = await config.rateLimitCoordinator!.acquire(
        { method: "GET", routeKey: "k", routeTemplate: "/users/:id", provisionalBucket: "p", parameters: {} },
        new AbortController().signal,
    )
    expect(grant).toEqual({ delayMs: 0 })
    expect(originalCalls).toBe(1)
})

test("HTTP coordinator server enforces health, timing-safe Bearer auth, JSON validation and body size cap", async () => {
    const authToken = "sidecar-secret-token-value"
    await using server = createRateLimitCoordinatorServer({
        host: await fixtureHost(),
        authToken,
        maxBodyBytes: 512,
    })
    const url = await server.start()
    expect(server.url).toBe(url)
    expect(server.address()).not.toBeNull()

    // Health check works without auth
    const health = await fetch(`${url}/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ ok: true, buckets: 0, globalPauseMs: 0 })

    // Missing, wrong-length and same-length wrong tokens are rejected with 401
    const sampleAcquire = JSON.stringify({
        method: "GET",
        routeKey: "r:1|r:1",
        routeTemplate: "/channels/:id/messages",
        provisionalBucket: "r:1",
        parameters: { channel_id: "77" },
    })
    for (const authorization of [undefined, "Bearer short", "Bearer sidecar-secret-token-WRONG", "Basic abc"]) {
        const res = await fetch(`${url}/v1/acquire`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                ...(authorization === undefined ? {} : { Authorization: authorization }),
            },
            body: sampleAcquire,
        })
        expect(res.status).toBe(401)
    }

    // Valid token + valid payload succeeds
    const okRes = await fetch(`${url}/v1/acquire`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
        body: sampleAcquire,
    })
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({ delayMs: 0, requestId: expect.any(String) })

    // Malformed JSON and extra unknown fields return 400
    const badJson = await fetch(`${url}/v1/acquire`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
        body: "{not-json",
    })
    expect(badJson.status).toBe(400)

    const unknownField = await fetch(`${url}/v1/acquire`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({
            method: "GET",
            routeKey: "r:1|r:1",
            routeTemplate: "/channels/:id/messages",
            provisionalBucket: "r:1",
            parameters: {},
            extra: true,
        }),
    })
    expect(unknownField.status).toBe(400)

    // Oversized body returns 413 Payload Too Large
    const oversized = await fetch(`${url}/v1/acquire`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({
            method: "GET",
            routeKey: "r:1|r:1",
            routeTemplate: `/channels/${"a".repeat(600)}`,
            provisionalBucket: "r:1",
            parameters: {},
        }),
    })
    expect(oversized.status).toBe(413)

    // Unknown route returns 404
    const missing = await fetch(`${url}/v1/unknown`)
    expect(missing.status).toBe(404)
})

test("two hosts share bucket and global 429 pacing through one loopback HTTP coordinator server", async () => {
    const authToken = "two-host-token"
    await using server = createRateLimitCoordinatorServer({ host: await fixtureHost(), authToken })
    const url = await server.start()

    let host2FluxerCalls = 0
    let host1Mode: "bucket429" | "global429" = "bucket429"

    await using host1 = createClient({
        token: "fixture-only-not-a-credential",
        rest: {
            rateLimitCoordinator: createHttpRateLimitCoordinator({ url, authToken, timeoutMs: 500 }),
            coordinatorTimeoutMs: 500,
        },
        transport: {
            fetch: async (target) => {
                if (target === discoveryUrl) return Response.json(hostedDiscoveryDocument)
                if (host1Mode === "bucket429") {
                    return new Response(JSON.stringify({ retry_after: 0.45, global: false }), {
                        status: 429,
                        headers: {
                            "retry-after": "0.45",
                            "x-ratelimit-bucket": "shared-bucket-1",
                            "x-ratelimit-limit": "5",
                            "x-ratelimit-remaining": "0",
                            "x-ratelimit-reset-after": "0.45",
                        },
                    })
                }
                return new Response(JSON.stringify({ retry_after: 0.5, global: true }), {
                    status: 429,
                    headers: {
                        "retry-after": "0.5",
                        "x-ratelimit-global": "true",
                        "x-ratelimit-scope": "global",
                    },
                })
            },
        },
    })

    await using host2 = createClient({
        token: "fixture-only-not-a-credential",
        rest: {
            rateLimitCoordinator: createHttpRateLimitCoordinator({ url, authToken, timeoutMs: 500 }),
            coordinatorTimeoutMs: 500,
        },
        transport: {
            fetch: async (target) => {
                if (target === discoveryUrl) return Response.json(hostedDiscoveryDocument)
                host2FluxerCalls += 1
                return Response.json({ ok: true })
            },
        },
    })

    // Resolve instance on both hosts before timing rate-limit assertions
    await settle(host1.instance.resolve())
    await settle(host2.instance.resolve())

    // 1. Host 1 hits a bucket 429 on /channels/77/messages and reports to the sidecar
    const host1Err = await expectErr(
        host1.rest.request({ method: "GET", path: "/channels/77/messages", timeoutMs: 400 }),
    )
    expect(host1Err).toMatchObject({ reason: "rateLimit" })

    // Wait until sidecar records the bucket observation
    await vi.waitFor(async () => {
        const health = (await (await fetch(`${url}/health`)).json()) as { buckets: number }
        expect(health.buckets).toBeGreaterThanOrEqual(1)
    })

    // Host 2 immediately refuses the same route when its deadline is shorter than the shared bucket pause
    const host2FastFail = await expectErr(
        host2.rest.request({ method: "GET", path: "/channels/77/messages", timeoutMs: 100 }),
    )
    expect(host2FastFail).toMatchObject({ reason: "rateLimit", outcome: "notDispatched" })
    expect("retryAfterMs" in host2FastFail ? host2FastFail.retryAfterMs : null).toBeGreaterThan(0)
    expect(host2FluxerCalls).toBe(0)

    // With enough deadline, Host 2 paces locally and succeeds once the shared bucket window reopens
    const host2Success = await settle(
        host2.rest.request<{ ok: boolean }>({ method: "GET", path: "/channels/77/messages", timeoutMs: 2_000 }),
    )
    expect(host2Success.body).toEqual({ ok: true })
    expect(host2FluxerCalls).toBe(1)

    // 2. Host 1 hits a global 429 -> Host 2 refuses an unrelated route without dispatching to Fluxer
    host1Mode = "global429"
    const globalErr = await expectErr(
        host1.rest.request({ method: "GET", path: "/channels/88/messages", timeoutMs: 120 }),
    )
    expect(globalErr).toMatchObject({ reason: "rateLimit" })

    await vi.waitFor(async () => {
        const health = (await (await fetch(`${url}/health`)).json()) as { globalPauseMs: number }
        expect(health.globalPauseMs).toBeGreaterThan(0)
    })

    const callsBeforeGlobal = host2FluxerCalls
    const host2GlobalFail = await expectErr(host2.rest.request({ method: "GET", path: "/users/99", timeoutMs: 100 }))
    expect(host2GlobalFail).toMatchObject({ reason: "rateLimit", outcome: "notDispatched" })
    expect(host2FluxerCalls).toBe(callsBeforeGlobal)
})

test("REST fails open with throttled ratelimit.coordinatorUnavailable Warn when sidecar is dead, slow or rejects auth", async () => {
    // 1. Dead sidecar (closed server)
    const deadServer = createRateLimitCoordinatorServer({ host: await fixtureHost() })
    const deadUrl = await deadServer.start()
    await deadServer.close()

    const deadLogs = captureLogs()
    await using deadClient = createClient({
        token: "fixture-only-not-a-credential",
        logging: deadLogs.logging,
        rest: {
            rateLimitCoordinator: createHttpRateLimitCoordinator({ url: deadUrl, timeoutMs: 100 }),
            coordinatorTimeoutMs: 100,
        },
        transport: {
            fetch: async (target) =>
                target === discoveryUrl ? Response.json(hostedDiscoveryDocument) : Response.json({ alive: true }),
        },
    })
    await settle(deadClient.instance.resolve())

    // Send 3 requests against dead sidecar: All succeed (fail-open), Warn logged at most once per minute
    for (let index = 0; index < 3; index++) {
        const response = await settle(deadClient.rest.request<{ alive: boolean }>({ method: "GET", path: "/users/1" }))
        expect(response.body).toEqual({ alive: true })
    }
    expect(deadLogs.withCode("ratelimit.coordinatorUnavailable")).toHaveLength(1)
    expect(deadLogs.withCode("ratelimit.coordinatorUnavailable")[0]?.level).toBe("warn")

    // 2. Slow/hanging custom coordinator bounded by coordinatorTimeoutMs fails open cleanly
    const slowLogs = captureLogs()
    const hangingCoordinator: RateLimitCoordinator = {
        acquire: (_request, signal) =>
            new Promise((_resolve, reject) => {
                signal.addEventListener("abort", () => reject(new Error("aborted")))
            }),
        report: () => new Promise(() => {}),
    }
    await using slowClient = createClient({
        token: "fixture-only-not-a-credential",
        logging: slowLogs.logging,
        rest: {
            rateLimitCoordinator: hangingCoordinator,
            coordinatorTimeoutMs: 40,
        },
        transport: {
            fetch: async (target) =>
                target === discoveryUrl ? Response.json(hostedDiscoveryDocument) : Response.json({ fast: true }),
        },
    })
    await settle(slowClient.instance.resolve())
    const fast = await settle(
        slowClient.rest.request<{ fast: boolean }>({ method: "GET", path: "/users/2", timeoutMs: 1_500 }),
    )
    expect(fast.body).toEqual({ fast: true })
    expect(slowLogs.withCode("ratelimit.coordinatorUnavailable")).toHaveLength(1)

    // 3. Wrong authToken against a live sidecar fails open with Warn
    await using authedServer = createRateLimitCoordinatorServer({
        host: await fixtureHost(),
        authToken: "right-token",
    })
    const authedUrl = await authedServer.start()
    const authLogs = captureLogs()
    await using wrongAuthClient = createClient({
        token: "fixture-only-not-a-credential",
        logging: authLogs.logging,
        rest: {
            rateLimitCoordinator: createHttpRateLimitCoordinator({
                url: authedUrl,
                authToken: "wrong-token",
                timeoutMs: 250,
            }),
            coordinatorTimeoutMs: 250,
        },
        transport: {
            fetch: async (target) =>
                target === discoveryUrl ? Response.json(hostedDiscoveryDocument) : Response.json({ passed: true }),
        },
    })
    await settle(wrongAuthClient.instance.resolve())
    const passed = await settle(wrongAuthClient.rest.request<{ passed: boolean }>({ method: "GET", path: "/users/3" }))
    expect(passed.body).toEqual({ passed: true })
    expect(authLogs.withCode("ratelimit.coordinatorUnavailable")).toHaveLength(1)
})

test("HTTP coordinator client enforces streaming maxResponseBodyBytes on chunked responses without Content-Length", async () => {
    let chunksSent = 0
    let abortedByClient = false
    const chunkedServer = createServer((_request, response) => {
        response.writeHead(200, { "content-type": "application/json" })
        response.on("close", () => {
            if (!response.writableEnded) abortedByClient = true
        })
        const push = () => {
            if (response.destroyed || response.writableEnded) return
            chunksSent += 1
            response.write("x".repeat(8_192))
            if (chunksSent < 100) setTimeout(push, 1)
            else response.end()
        }
        push()
    })
    const host = await fixtureHost()
    await new Promise<void>((resolve) => chunkedServer.listen(0, host, resolve))
    const address = chunkedServer.address() as AddressInfo
    const url = `http://${address.address.includes(":") ? `[${address.address}]` : address.address}:${address.port}`
    try {
        const coordinator = createHttpRateLimitCoordinator({
            url,
            timeoutMs: 1_000,
        })
        // Fails open with delayMs: 0 once streaming reader cancels at the 64 KiB cap without buffering all 800 KiB
        const grant = await coordinator.acquire(
            { method: "GET", routeKey: "k", routeTemplate: "/users/:id", provisionalBucket: "p", parameters: {} },
            new AbortController().signal,
        )
        expect(grant).toEqual({ delayMs: 0 })
        await vi.waitFor(() => expect(abortedByClient || chunksSent < 50).toBe(true))
    } finally {
        await new Promise<void>((resolve) => chunkedServer.close(() => resolve()))
    }
})

test("HTTP coordinator server rejects excessive retryAfterMs/resetAfterMs, closes oversized chunked 413s, and coalesces start/close", async () => {
    const host = await fixtureHost()
    const server = createRateLimitCoordinatorServer({ host, maxBodyBytes: 256 })

    // Concurrent start() calls coalesce onto one listening server and URL
    const [urlA, urlB] = await Promise.all([server.start(), server.start()])
    expect(urlA).toBe(urlB)

    // Excessive retryAfterMs and resetAfterMs are rejected with 400 and never poison globalUntil
    for (const badBody of [
        { routeKey: "r", provisionalBucket: "b", retryAfterMs: 1e308, global: true },
        { routeKey: "r", provisionalBucket: "b", retryAfterMs: 86_400_001, global: true },
        { routeKey: "r", provisionalBucket: "b", resetAfterMs: 86_400_001 },
    ]) {
        const badRes = await fetch(`${urlA}/v1/report`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(badBody),
        })
        expect(badRes.status).toBe(400)
    }
    const health = (await (await fetch(`${urlA}/health`)).json()) as { globalPauseMs: number; buckets: number }
    expect(health.globalPauseMs).toBe(0)
    expect(health.buckets).toBe(0)

    // Oversized body returns 413 with Connection: close
    const oversized = await fetch(`${urlA}/v1/acquire`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pad: "a".repeat(512) }),
    })
    expect(oversized.status).toBe(413)
    expect(oversized.headers.get("connection")?.toLowerCase()).toBe("close")

    await server.close()

    // Calling close() while start() is binding rejects start() and leaks no server
    const racing = createRateLimitCoordinatorServer({ host })
    const starting = racing.start()
    const closing = racing.close()
    await expect(starting).rejects.toThrow(/closed/i)
    await closing
    expect(racing.url).toBeNull()
})

test("HTTP coordinator factories validate URLs, authToken header safety and unknown option keys", () => {
    for (const badUrl of [
        "http://user:pass@127.0.0.1:8080",
        "http://127.0.0.1:8080/api?foo=bar",
        "http://127.0.0.1:8080/api#frag",
    ]) {
        expect(() => createHttpRateLimitCoordinator({ url: badUrl })).toThrow(ConfigurationError)
    }

    for (const badToken of ["bad\r\ntoken", "bad\ntoken", "bad token", "bad\u0000token", ""]) {
        expect(() => createHttpRateLimitCoordinator({ url: "http://127.0.0.1:8080", authToken: badToken })).toThrow(
            ConfigurationError,
        )
        expect(() => createRateLimitCoordinatorServer({ authToken: badToken })).toThrow(ConfigurationError)
    }

    expect(() => createHttpRateLimitCoordinator({ url: "http://127.0.0.1:8080", timoutMs: 1_000 } as never)).toThrow(
        expect.objectContaining({ _tag: "ConfigurationError", hint: expect.stringContaining("timeoutMs") }),
    )
    expect(() => createRateLimitCoordinatorServer({ portt: 8080 } as never)).toThrow(
        expect.objectContaining({ _tag: "ConfigurationError", hint: expect.stringContaining("port") }),
    )
})

test("HTTP coordinator aborts stalled response bodies and distinguishes body failure reasons", async () => {
    const sampleRequest = {
        method: "GET",
        routeKey: "GET /channels/:id|1",
        routeTemplate: "GET /channels/:id",
        provisionalBucket: "GET /channels/:id",
        parameters: { channelId: "1" },
    }

    // 1. Stalled response body aborts when coordinator timeoutMs fires and fails open
    let stalledCancelled = 0
    const unavailableReasons: string[] = []
    const slowBodyCoord = createHttpRateLimitCoordinator({
        url: "http://127.0.0.1:9999",
        timeoutMs: 30,
        fetch: async () =>
            new Response(
                new ReadableStream<Uint8Array>({
                    cancel() {
                        stalledCancelled += 1
                    },
                }),
                { status: 200 },
            ),
    })
    onCoordinatorUnavailable(slowBodyCoord, (err) => {
        unavailableReasons.push(err instanceof Error ? err.message : String(err))
    })
    const grant = await slowBodyCoord.acquire(sampleRequest, new AbortController().signal)
    expect(grant).toEqual({ delayMs: 0 })
    expect(stalledCancelled).toBe(1)
    expect(unavailableReasons[0]).toMatch(/timed out/i)

    // 2. Distinguishes missing body, invalid UTF-8 and size-cap overflow in unavailability notices
    const modes: Array<{
        readonly label: string
        readonly response: () => Response
        readonly expected: RegExp
    }> = [
        { label: "missing", response: () => new Response(null, { status: 200 }), expected: /empty response body/i },
        {
            label: "invalidUtf8",
            response: () => new Response(new Uint8Array([0xff, 0xfe]), { status: 200 }),
            expected: /invalid UTF-8/i,
        },
        {
            label: "tooLarge",
            response: () => new Response("x".repeat(16_384), { status: 200 }),
            expected: /exceeded size cap/i,
        },
    ]
    for (const entry of modes) {
        const reasons: string[] = []
        const coord = createHttpRateLimitCoordinator({
            url: "http://127.0.0.1:9999",
            fetch: async () => entry.response(),
        })
        onCoordinatorUnavailable(coord, (err) => {
            reasons.push(err instanceof Error ? err.message : String(err))
        })
        expect(await coord.acquire(sampleRequest, new AbortController().signal)).toEqual({ delayMs: 0 })
        expect(reasons).toHaveLength(1)
        expect(reasons[0]).toMatch(entry.expected)
    }
})

test("HTTP coordinator rejects NUL hosts before calling listen", async () => {
    const listen = vi.spyOn(HttpServer.prototype, "listen")
    await using server = createRateLimitCoordinatorServer({ host: "127.0.0.1\0bad" })
    await expect(server.start()).rejects.toBeInstanceOf(TypeError)
    expect(listen).not.toHaveBeenCalled()
    expect(server.address()).toBeNull()
})

test("HTTP coordinator can start again after listen throws synchronously", async () => {
    const host = await fixtureHost()
    const failure = new Error("Listen failed")
    vi.spyOn(HttpServer.prototype, "listen").mockImplementationOnce(() => {
        throw failure
    })
    await using server = createRateLimitCoordinatorServer({ host })
    await expect(server.start()).rejects.toBe(failure)
    expect(server.address()).toBeNull()
    await server.start()
    expect(server.address()?.host).toBe(host)
})

test("HTTP coordinator server settles cleanly on abrupt client TCP close mid-body", async () => {
    // Live TCP abrupt close mid-body (Content-Length and chunked) against a real coordinator server
    const server = createRateLimitCoordinatorServer({ host: await fixtureHost() })
    const url = await server.start()
    const address = server.address()!

    const sendPartialAndDestroy = (rawRequest: string) =>
        new Promise<void>((resolve, reject) => {
            const socket = createConnection({ host: address.host, port: address.port }, () => {
                socket.write(rawRequest, () => {
                    socket.destroy()
                })
            })
            socket.once("close", () => resolve())
            socket.once("error", reject)
        })

    await sendPartialAndDestroy(
        'POST /v1/acquire HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"method":"GET","part":',
    )
    await sendPartialAndDestroy(
        'POST /v1/acquire HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n10\r\n{"method":"GET",',
    )

    // Server remains healthy and responsive after abrupt disconnects, and close() completes promptly
    const health = await fetch(`${url}/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ ok: true, buckets: 0, globalPauseMs: 0 })

    const acquire = await fetch(`${url}/v1/acquire`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            method: "GET",
            routeKey: "r:1|r:1",
            routeTemplate: "/channels/:id/messages",
            provisionalBucket: "r:1",
            parameters: { channel_id: "1" },
        }),
    })
    expect(acquire.status).toBe(200)
    expect(await acquire.json()).toEqual({ delayMs: 0, requestId: expect.any(String) })

    await server.close()
})

test("only the granted refill request can reopen a shared bucket after an out-of-order report", async () => {
    let now = 0
    await using server = createRateLimitCoordinatorServer({ host: await fixtureHost(), now: () => now })
    const url = await server.start()
    const first = createHttpRateLimitCoordinator({ url })
    const second = createHttpRateLimitCoordinator({ url })
    const route = {
        method: "GET",
        routeKey: "r:1|r:1",
        routeTemplate: "/channels/:id/messages",
        provisionalBucket: "r:1",
        parameters: { channel_id: "77" },
    }
    const report = { ...route, bucket: "server-bucket", limit: 5, remaining: 2, resetAfterMs: 10_000, status: 200 }
    const signal = AbortSignal.timeout(5000)
    expect(await first.acquire(route, signal)).toEqual({ delayMs: 0, requestId: expect.any(String) })
    expect(await second.acquire(route, signal)).toEqual({ delayMs: 0, requestId: expect.any(String) })
    await second.report({ ...report, remaining: 0 })
    now = 3000
    const grant = await second.acquire(route, signal)
    expect(grant.requestId).toBeTypeOf("string")
    expect((await first.acquire(route, signal)).delayMs).toBeGreaterThan(0)
    now += 10
    await first.report(report)
    expect((await first.acquire(route, signal)).delayMs).toBeGreaterThan(0)
    await first.report({ ...report, requestId: "stale" })
    expect((await first.acquire(route, signal)).delayMs).toBeGreaterThan(0)
    await second.report({ ...report, requestId: grant.requestId! })
    expect(await first.acquire(route, signal)).toEqual({ delayMs: 0, requestId: expect.any(String) })
})

test("REST echoes the grant ID to the coordinator only", async () => {
    const seen: (string | undefined)[] = []
    const requests: string[] = []
    await using client = createClient({
        token: "fixture-only-not-a-credential",
        rest: {
            rateLimitCoordinator: {
                async acquire() {
                    return { delayMs: 0, requestId: "probe_1" }
                },
                async report(observation) {
                    seen.push(observation.requestId)
                },
            },
        },
        transport: {
            fetch: async (target, init) => {
                if (target === discoveryUrl) return Response.json(hostedDiscoveryDocument)
                requests.push(JSON.stringify([target, Array.from(new Headers(init?.headers)), init?.body]))
                return Response.json({ ok: true })
            },
        },
    })
    await settle(client.rest.request({ method: "GET", path: "/channels/77/messages" }))
    expect(seen).toEqual(["probe_1"])
    expect(requests).toHaveLength(1)
    expect(requests[0]).not.toContain("probe_1")
})

test("an unanswered remote probe spends one refill, and its late report cannot release the replacement", async () => {
    let now = 0
    await using server = createRateLimitCoordinatorServer({ host: await fixtureHost(), now: () => now })
    const host = createHttpRateLimitCoordinator({ url: await server.start() })
    const route = {
        method: "GET",
        routeKey: "a|a",
        routeTemplate: "/users/:id",
        provisionalBucket: "a",
        parameters: {},
    }
    const report = { ...route, bucket: "users", limit: 10, remaining: 0, resetAfterMs: 2000, status: 200 }
    const ask = () => host.acquire(route, AbortSignal.timeout(2000))
    await host.report(report)
    now = 200
    const lost = await ask()
    expect(lost.requestId).toBeTypeOf("string")
    expect((await ask()).delayMs).toBe(223)
    now += 222
    expect((await ask()).delayMs).toBe(1)
    now++
    const next = await ask()
    expect(next.requestId).toBeTypeOf("string")
    expect(next.requestId).not.toBe(lost.requestId)
    await host.report({ ...report, requestId: lost.requestId!, remaining: 5 })
    expect((await ask()).delayMs).toBeGreaterThan(0)
    await host.report({ ...report, requestId: next.requestId!, remaining: 1 })
    expect(await ask()).toEqual({ delayMs: 0, requestId: expect.any(String) })
})

test("shutdown cancels coordinator reports and waits for cleanup only up to the coordinator timeout", async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const client = createClient({
        token: "fixture-only-not-a-credential",
        rest: {
            coordinatorTimeoutMs: 1000,
            rateLimitCoordinator: {
                async acquire() {
                    return { delayMs: 0 }
                },
                async report(_observation, signal) {
                    signal!.addEventListener("abort", () => started.resolve(), { once: true })
                    await release.promise
                },
            },
        },
        transport: {
            fetch: async (target) => Response.json(target === discoveryUrl ? hostedDiscoveryDocument : { ok: true }),
        },
    })
    await settle(client.rest.request({ method: "GET", path: "/users/1" }))
    let complete = false
    const close = client.shutdown().then(() => {
        complete = true
    })
    await started.promise
    await new Promise<void>((resolve) => setImmediate(resolve))
    try {
        expect(complete).toBe(false)
    } finally {
        release.resolve()
        await close
    }
    expect(complete).toBe(true)

    const stuck = createClient({
        token: "fixture-only-not-a-credential",
        rest: {
            coordinatorTimeoutMs: 50,
            rateLimitCoordinator: {
                async acquire() {
                    return { delayMs: 0 }
                },
                report() {
                    return new Promise<void>(() => {})
                },
            },
        },
        transport: {
            fetch: async (target) => Response.json(target === discoveryUrl ? hostedDiscoveryDocument : { ok: true }),
        },
    })
    await settle(stuck.rest.request({ method: "GET", path: "/users/1" }))
    await stuck.shutdown()
})

test("late responses cannot erase a remote refill, consume the next probe or strand a failed probe", async () => {
    let now = 1000
    await using server = createRateLimitCoordinatorServer({ host: await fixtureHost(), now: () => now })
    const host = createHttpRateLimitCoordinator({ url: await server.start() })
    const route = {
        method: "GET",
        routeKey: "u|u",
        routeTemplate: "/users/:id",
        provisionalBucket: "u",
        parameters: {},
    }
    const drained = { ...route, status: 200, bucket: "users", remaining: 0, limit: 10, resetAfterMs: 2000 }
    const ask = () => host.acquire(route, AbortSignal.timeout(2000))
    await host.report(drained)
    now += 10
    await host.report({ ...drained, remaining: 3, resetAfterMs: 1900 })
    expect((await ask()).delayMs).toBe(190)
    now = 1200
    const lost = await ask()
    expect(lost.requestId).toBeTypeOf("string")
    now += 10
    await host.report({ ...drained, remaining: 3, resetAfterMs: 1900 })
    expect((await ask()).delayMs).toBe(213)
    now = 1423
    const incomplete = await ask()
    expect(incomplete.requestId).toBeTypeOf("string")
    await host.report({ ...route, requestId: incomplete.requestId!, status: 500 })
    expect((await ask()).delayMs).toBeGreaterThan(223)
    now += 10
    await host.report(drained)
    expect((await ask()).delayMs).toBe(200)
    now += 200
    const current = await ask()
    expect(current.requestId).toBeTypeOf("string")
    now += 10
    await host.report(drained)
    expect((await ask()).delayMs).toBeGreaterThan(0)
    await host.report({ ...drained, requestId: current.requestId!, remaining: 5 })
    expect((await ask()).delayMs).toBe(0)
})

test("a 429 without the resource needed to identify the bucket still pauses all hosts", async () => {
    await using server = createRateLimitCoordinatorServer({ host: await fixtureHost(), now: () => 0 })
    const host = createHttpRateLimitCoordinator({ url: await server.start() })
    await host.report({
        method: "POST",
        routeKey: "a|a",
        routeTemplate: "/channels/:id/messages",
        provisionalBucket: "a",
        parameters: {},
        bucket: "147bdb3b2a76145f",
        limit: 10,
        remaining: 1,
        resetAfterMs: 5000,
        status: 429,
    })
    const grant = await host.acquire(
        { method: "GET", routeKey: "u|u", routeTemplate: "/users/:id", provisionalBucket: "u", parameters: {} },
        AbortSignal.timeout(2000),
    )
    expect(grant.delayMs).toBe(5000)
})

/** One shared Fluxer bucket with the limits of message sends, and hosts that ask one server before they spend from it */
async function sharedBucket() {
    let now = 0
    let level = 0
    let updated = 0
    const limit = 20
    const server = createRateLimitCoordinatorServer({ host: await fixtureHost(), now: () => now })
    const coordinator = createHttpRateLimitCoordinator({ url: await server.start(), timeoutMs: 5_000 })
    const route = {
        method: "POST",
        routeKey: "r:1|r:1",
        routeTemplate: "/channels/:id/messages",
        provisionalBucket: "r:1",
        parameters: { channel_id: "77" },
    }
    const ask = () => coordinator.acquire(route, AbortSignal.timeout(5_000))
    /** Fluxer counts one request and answers with what is left. A refused request would fail the test */
    const spend = () => {
        level = Math.max(0, level - (now - updated) / 500)
        updated = now
        level++
        expect(level).toBeLessThanOrEqual(limit)
        return { status: 200, limit, remaining: Math.floor(limit - level), resetAfterMs: Math.ceil(level * 500) }
    }
    return {
        ask,
        spend,
        report: (answer: ReturnType<typeof spend>, requestId?: string) =>
            coordinator.report({
                ...route,
                ...answer,
                bucket: createHash("sha256").update("channel:message:create::channel_id").digest("hex").slice(0, 16),
                ...(requestId === undefined ? {} : { requestId }),
            }),
        advance: (ms: number) => {
            now += ms
        },
        [Symbol.asyncDispose]: () => server.close(),
    }
}

test("bursts within Fluxer's refills never wait at the shared server, in whatever order hosts report", async () => {
    await using shared = await sharedBucket()
    for (const size of [10, 8, 6, 6, 6, 6, 6, 6]) {
        const answers = []
        for (let index = 0; index < size; index++) {
            const grant = await shared.ask()
            expect(grant).toEqual({ delayMs: 0, requestId: expect.any(String) })
            answers.push({ answer: shared.spend(), id: grant.requestId! })
        }
        for (const { answer, id } of answers.reverse()) await shared.report(answer, id)
        shared.advance(3_000)
    }
})

test("a report without its grant's ID ends one grant but never adds shared requests", async () => {
    await using shared = await sharedBucket()
    for (let index = 0; index < 19; index++) {
        expect((await shared.ask()).delayMs).toBe(0)
        await shared.report(shared.spend())
    }
    // Fluxer refilled 10 requests, but the answer of an older client leaves the known single request as it was
    shared.advance(5_000)
    expect((await shared.ask()).delayMs).toBe(0)
    await shared.report(shared.spend())
    expect((await shared.ask()).delayMs).toBeGreaterThan(0)
})

test("grants that a dead host never reports hold back shared requests for a limited time only", async () => {
    await using shared = await sharedBucket()
    const first = await shared.ask()
    await shared.report(shared.spend(), first.requestId)
    const lost = []
    for (let index = 0; index < 10; index++) lost.push((await shared.ask()).requestId!)
    // Fluxer counted none of them, but it could count any of them later
    const alive = await shared.ask()
    await shared.report(shared.spend(), alive.requestId)
    let spare = 0
    while ((await shared.ask()).delayMs === 0) spare++
    expect(spare).toBe(8)
    shared.advance(60_000)
    for (let index = 0; index < 20; index++) {
        const grant = await shared.ask()
        expect(grant.delayMs).toBe(0)
        await shared.report(shared.spend(), grant.requestId)
    }
    // A report after the limit says nothing about requests granted since
    await shared.report({ status: 200, limit: 20, remaining: 19, resetAfterMs: 500 }, lost[0])
    expect((await shared.ask()).delayMs).toBeGreaterThan(0)
})
