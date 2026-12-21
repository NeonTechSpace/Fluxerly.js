import { Cause, Effect, Exit, Scope } from "effect"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import {
    errors,
    oauth as defaultApi,
    OAuthScopes,
    type LogRecord,
    type OAuthClient as DefaultOAuthClient,
    type OAuthRequestInput,
    type OAuthRequestResponse,
} from "../../../src/index.js"
import { oauth as native, type OAuthClient as NativeOAuthClient } from "../../../src/effect.js"
import { modes, type Mode } from "../../support/both-apis.js"
import { waitUntil } from "../../support/clock.js"
import { stubFetchWithHostedDiscovery } from "../../support/hosted-discovery.js"
import { settle, typedResult } from "../../support/settle.js"

afterEach(() => vi.unstubAllGlobals())

async function openOAuth(
    mode: Mode,
    logging?: {
        readonly level?: "trace" | "debug" | "info" | "warn" | "error"
        readonly sink?: (record: LogRecord) => void
    },
) {
    const scope = Scope.makeUnsafe()
    const config = {
        clientId: "1234567890",
        clientSecret: "client-secret-value",
        ...(logging === undefined ? {} : { logging }),
    }
    const client: DefaultOAuthClient | NativeOAuthClient =
        mode === "default"
            ? defaultApi.create(config)
            : await Effect.runPromise(native.create(config).pipe(Scope.provide(scope)))
    onTestFinished(async () => {
        if (mode === "default") await (client as DefaultOAuthClient).shutdown()
        else await Effect.runPromise(Scope.close(scope, Exit.void))
    })
    return {
        client,
        request: async <T = unknown>(
            accessToken: string,
            input: OAuthRequestInput,
            options?: { timeoutMs?: number; signal?: AbortSignal; [key: string]: unknown },
        ): Promise<OAuthRequestResponse<T>> => {
            if (mode === "default")
                return settle((client as DefaultOAuthClient).request<T>(accessToken, input, options))
            const { signal, ...requestOptions } = options ?? {}
            const result = await Effect.runPromise(
                typedResult(
                    (client as NativeOAuthClient).request<T>(
                        accessToken,
                        input,
                        Object.keys(requestOptions).length ? (requestOptions as never) : undefined,
                    ),
                ),
                signal ? { signal } : undefined,
            )
            if (result._tag === "Failure") throw result.failure
            return result.success
        },
        authorizationUrl: async (state: string): Promise<string> => {
            const pkce = (mode === "default" ? defaultApi : native).createPkce()
            const input = {
                redirectUri: "https://example.test/callback",
                scopes: [OAuthScopes.Identify],
                state,
                codeChallenge: pkce.challenge,
            }
            if (mode === "default") return settle((client as DefaultOAuthClient).authorizationUrl(input))
            return Effect.runPromise((client as NativeOAuthClient).authorizationUrl(input))
        },
        shutdown: async () => {
            if (mode === "default") await (client as DefaultOAuthClient).shutdown()
            else await Effect.runPromise((client as NativeOAuthClient).shutdown())
        },
    }
}

test("oauth.createState generates unique 256-bit base64url CSRF state strings across both APIs", () => {
    expect(native.createState).toBe(defaultApi.createState)
    const generated = new Set<string>()
    for (let index = 0; index < 32; index++) {
        const state = defaultApi.createState()
        expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/)
        generated.add(state)
    }
    expect(generated.size).toBe(32)
})

test.each(modes)("%s accepts oauth.createState in authorizationUrl", async (mode) => {
    stubFetchWithHostedDiscovery(async () => new Response(null, { status: 404 }))
    const api = await openOAuth(mode)
    const state = (mode === "default" ? defaultApi : native).createState()
    const url = new URL(await api.authorizationUrl(state))
    expect(url.searchParams.get("state")).toBe(state)
})

test.each(modes)(
    "%s executes delegated GET/POST/PATCH/PUT/DELETE requests with JSON, text and empty bodies",
    async (mode) => {
        const seen: { url: string; method: string; headers: Record<string, string>; body: string | null }[] = []
        stubFetchWithHostedDiscovery(async (url: string, init: RequestInit) => {
            const headers: Record<string, string> = {}
            new Headers(init.headers).forEach((value, name) => {
                headers[name] = value
            })
            seen.push({
                url,
                method: init.method ?? "GET",
                headers,
                body: typeof init.body === "string" ? init.body : null,
            })
            const pathname = new URL(url).pathname
            if (pathname.endsWith("/users/@me"))
                return new Response(JSON.stringify({ id: "42", username: "alice" }), {
                    status: 200,
                    headers: { "Content-Type": "application/json; charset=utf-8", "X-Trace-Id": "trace-1" },
                })
            if (pathname.endsWith("/items"))
                return new Response(JSON.stringify({ created: true }), {
                    status: 201,
                    headers: { "Content-Type": "application/problem+json" },
                })
            if (pathname.endsWith("/plain"))
                return new Response("plain-reply", {
                    status: 200,
                    headers: { "Content-Type": "text/plain; charset=utf-8" },
                })
            if (pathname.endsWith("/no-ct-json"))
                return new Response(new TextEncoder().encode('{"ok":true}'), { status: 200 })
            if (pathname.endsWith("/no-ct-text"))
                return new Response(new TextEncoder().encode("raw-text"), { status: 200 })
            if (pathname.endsWith("/empty")) return new Response(null, { status: 204 })
            return new Response("", { status: 200 })
        })
        const api = await openOAuth(mode)
        const accessToken = "user-access-token-value"

        const getRes = await api.request<{ id: string; username: string }>(accessToken, {
            method: "GET",
            path: "/users/@me",
            query: { with_counts: true, limit: 25, tag: ["a", "b"], skip: undefined },
            headers: { "X-Custom": "hello\t\u00ff" },
        })
        expect(getRes).toEqual({
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8", "x-trace-id": "trace-1" },
            body: { id: "42", username: "alice" },
        })
        expect(Object.isFrozen(getRes)).toBe(true)
        expect(Object.isFrozen(getRes.headers)).toBe(true)

        const postRes = await api.request<{ created: boolean }>(accessToken, {
            method: "POST",
            path: "/items",
            body: { name: "widget" },
        })
        expect(postRes.status).toBe(201)
        expect(postRes.body).toEqual({ created: true })

        const patchRes = await api.request<string>(accessToken, {
            method: "PATCH",
            path: "/plain",
            body: { edit: 1 },
        })
        expect(patchRes.body).toBe("plain-reply")

        const putRes = await api.request(accessToken, { method: "PUT", path: "/no-ct-json", body: { n: 1 } })
        expect(putRes.body).toEqual({ ok: true })

        const textRes = await api.request(accessToken, { method: "GET", path: "/no-ct-text" })
        expect(textRes.body).toBe("raw-text")

        const deleteRes = await api.request(accessToken, { method: "DELETE", path: "/empty" })
        expect(deleteRes.status).toBe(204)
        expect(deleteRes.body).toBeUndefined()

        const empty200 = await api.request(accessToken, { method: "GET", path: "/empty-200" })
        expect(empty200.status).toBe(200)
        expect(empty200.body).toBeUndefined()

        expect(seen[0]).toEqual({
            url: "https://fluxer.com/api/v1/users/@me?with_counts=true&limit=25&tag=a&tag=b",
            method: "GET",
            headers: expect.objectContaining({ authorization: `Bearer ${accessToken}`, "x-custom": "hello\t\u00ff" }),
            body: null,
        })
        expect(seen[1]).toEqual({
            url: "https://fluxer.com/api/v1/items",
            method: "POST",
            headers: expect.objectContaining({
                authorization: `Bearer ${accessToken}`,
                "content-type": "application/json",
            }),
            body: '{"name":"widget"}',
        })
    },
)

test.each(modes)("%s never leaks access tokens or raw path IDs to logs or errors", async (mode) => {
    const records: LogRecord[] = []
    stubFetchWithHostedDiscovery(async () =>
        Response.json({ code: "INVALID_AUTH_TOKEN", message: "unauthorized" }, { status: 401 }),
    )
    const api = await openOAuth(mode, { level: "debug", sink: (record) => records.push(record) })
    const secretToken = "delegated-user-secret-token-987654321"

    let failure: unknown
    try {
        await api.request(secretToken, { method: "GET", path: "/guilds/123456789012345678/members/987654321098765432" })
    } catch (error) {
        failure = error
    }
    expect(failure).toMatchObject({
        _tag: "OAuthOperationError",
        operation: "oauth.request",
        reason: "rejected",
        outcome: "rejected",
        status: 401,
        details: expect.objectContaining({ read: true }),
    })
    expect(JSON.stringify(failure)).not.toContain(secretToken)
    expect(JSON.stringify(records)).not.toContain(secretToken)
    expect(JSON.stringify(records)).not.toContain("123456789012345678")
    expect(JSON.stringify(records)).not.toContain("987654321098765432")
    expect(records.filter((record) => record.code === "rest.rejected")).toEqual([])
    const debugReq = records.find((record) => record.code === "rest.request")
    expect(debugReq?.route).toBe("/guilds/:id/members/:id")
})

test.each(modes)(
    "%s rejects invalid accessToken, path, query, body and headers locally before dispatch",
    async (mode) => {
        const fetch = vi.fn()
        stubFetchWithHostedDiscovery(fetch)
        const api = await openOAuth(mode)

        const valid: OAuthRequestInput = { method: "GET", path: "/users/@me" }
        for (const badToken of [
            "",
            "line1\r\nline2",
            "has\nnewline",
            "null\0byte",
            "bad\u0100",
            "bad token",
            123 as unknown as string,
        ]) {
            await expect(api.request(badToken, valid)).rejects.toMatchObject({
                _tag: "OAuthOperationError",
                operation: "oauth.request",
                reason: "input",
                outcome: "notDispatched",
                inputValidation: expect.objectContaining({ path: "accessToken" }),
                details: expect.objectContaining({ read: true }),
            })
        }
        await expect(api.request("", { method: "POST", path: "/items", body: { ok: 1 } })).rejects.toMatchObject({
            _tag: "OAuthOperationError",
            operation: "oauth.request",
            reason: "input",
            outcome: "notDispatched",
            inputValidation: expect.objectContaining({ path: "accessToken" }),
            details: expect.objectContaining({ read: false }),
        })

        const circular: Record<string, unknown> = {}
        circular.self = circular

        const invalidInputs: [string, unknown][] = [
            ["input", null],
            ["input", { ...valid, extra: true }],
            ["input", { method: "POST", path: "/items", extra: true }],
            ["method", { method: "TRACE", path: "/users/@me" }],
            ["path", { method: "GET", path: "users/@me" }],
            ["path", { method: "GET", path: "//evil.test/users/@me" }],
            ["path", { method: "GET", path: "/users/../@me" }],
            ["path", { method: "GET", path: "/v1/users/@me" }],
            ["path", { method: "GET", path: "/webhooks/1234567890/secret-token" }],
            ["path", { method: "GET", path: "/users/@me?inline=1" }],
            ["query", { method: "GET", path: "/users/@me", query: { "": "1" } }],
            ["query", { method: "GET", path: "/users/@me", query: { count: Number.NaN } }],
            ["body", { method: "GET", path: "/users/@me", body: { hello: 1 } }],
            ["body", { method: "POST", path: "/items", body: circular }],
            ["body", { method: "POST", path: "/items", body: 1n }],
            ["headers", { method: "GET", path: "/users/@me", headers: "invalid" }],
            ["headers", { method: "GET", path: "/users/@me", headers: { Authorization: "Bearer other" } }],
            ["headers", { method: "GET", path: "/users/@me", headers: { cookie: "a=b" } }],
            ["headers", { method: "GET", path: "/users/@me", headers: { Host: "other.test" } }],
            ["headers", { method: "GET", path: "/users/@me", headers: { "Content-Length": "10" } }],
            ["headers", { method: "GET", path: "/users/@me", headers: { "X-Dup": "1", "x-dup": "2" } }],
            ["headers", { method: "POST", path: "/items", body: { ok: 1 }, headers: { "Content-Type": "text/plain" } }],
            ["headers", { method: "GET", path: "/users/@me", headers: { "X-Bad": "a\r\nb" } }],
            ["headers", { method: "GET", path: "/users/@me", headers: { "X-Bad": "\u0100" } }],
            ["headers", { method: "POST", path: "/items", headers: { "X-Bad": "a\u0001b" } }],
            ["headers", { method: "POST", path: "/items", headers: { "X-Bad": "a\u007fb" } }],
            ["headers", { method: "GET", path: "/users/@me", headers: { "Bad Header": "1" } }],
        ]
        for (const [expectedPath, input] of invalidInputs) {
            const expectedRead =
                typeof input === "object" && input !== null && (input as { method?: unknown }).method === "GET"
            const isUnsupportedKey =
                expectedPath === "input" && typeof input === "object" && input !== null && "extra" in input
            await expect(api.request("valid-token", input as OAuthRequestInput)).rejects.toMatchObject({
                _tag: "OAuthOperationError",
                operation: "oauth.request",
                reason: "input",
                outcome: "notDispatched",
                inputValidation: expect.objectContaining({
                    path: expectedPath === "input" ? expect.any(String) : expectedPath,
                }),
                ...(expectedPath === "headers" ||
                expectedPath === "path" ||
                expectedPath === "query" ||
                expectedPath === "body" ||
                isUnsupportedKey
                    ? { details: expect.objectContaining({ read: expectedRead }) }
                    : {}),
            })
        }
        expect(fetch).not.toHaveBeenCalled()
    },
)

test.each(modes)("%s enforces response cap, response format checks and read vs write error outcomes", async (mode) => {
    let reply: () => Response = () => new Response(new Uint8Array(1_048_577), { status: 200 })
    stubFetchWithHostedDiscovery(async () => reply())
    const api = await openOAuth(mode)

    await expect(api.request("token", { method: "GET", path: "/large" })).rejects.toMatchObject({
        _tag: "OAuthOperationError",
        operation: "oauth.request",
        reason: "response",
        status: 200,
        details: expect.objectContaining({ read: true }),
    })

    reply = () => new Response("{broken", { status: 200, headers: { "Content-Type": "application/json" } })
    await expect(api.request("token", { method: "GET", path: "/broken" })).rejects.toMatchObject({
        _tag: "OAuthOperationError",
        operation: "oauth.request",
        reason: "response",
        status: 200,
    })

    reply = () =>
        new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: { "Content-Type": "application/octet-stream" },
        })
    await expect(api.request("token", { method: "GET", path: "/binary" })).rejects.toMatchObject({
        _tag: "OAuthOperationError",
        operation: "oauth.request",
        reason: "response",
        status: 200,
    })

    reply = () => new Response("server error", { status: 502 })
    let writeFailure: unknown
    try {
        await api.request("token", { method: "POST", path: "/items", body: { x: 1 } })
    } catch (error) {
        writeFailure = error
    }
    expect(writeFailure).toMatchObject({
        _tag: "OAuthOperationError",
        operation: "oauth.request",
        reason: "rejected",
        outcome: "unknown",
        status: 502,
        details: expect.objectContaining({ read: false }),
    })
    expect(errors.isRetryable(writeFailure)).toBe(false)

    reply = () => new Response("", { status: 429, headers: { "Retry-After": "3" } })
    await expect(api.request("token", { method: "GET", path: "/limited" })).rejects.toMatchObject({
        _tag: "OAuthOperationError",
        operation: "oauth.request",
        reason: "rateLimit",
        outcome: "rejected",
        status: 429,
        retryAfterMs: 3_000,
    })
})

test.each(modes)("%s enforces concurrency limit of 8, timeout, cancellation and closed client", async (mode) => {
    const releases: (() => void)[] = []
    stubFetchWithHostedDiscovery(
        (_url: string, init: RequestInit) =>
            new Promise<Response>((resolve, reject) => {
                init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
                releases.push(() => resolve(Response.json({ ok: true })))
            }),
    )
    const api = await openOAuth(mode)

    const pending = Array.from({ length: 8 }, () => api.request("token", { method: "GET", path: "/users/@me" }))
    await expect(api.request("token", { method: "GET", path: "/users/@me" })).rejects.toMatchObject({
        _tag: "OAuthOperationError",
        operation: "oauth.request",
        reason: "busy",
        outcome: "notDispatched",
    })
    await waitUntil(() => releases.length === 8, { message: "Expected 8 concurrent requests to start" })
    for (const release of releases.splice(0)) release()
    await Promise.all(pending)

    const timeoutFailure = await api
        .request("token", { method: "GET", path: "/slow" }, { timeoutMs: 25 })
        .catch((error: unknown) => error)
    expect(timeoutFailure).toMatchObject({
        _tag: "OAuthOperationError",
        operation: "oauth.request",
        reason: "timeout",
        outcome: "unknown",
        details: expect.objectContaining({ read: true }),
    })
    expect(errors.isRetryable(timeoutFailure)).toBe(true)

    const writeTimeout = await api
        .request("token", { method: "POST", path: "/slow", body: { a: 1 } }, { timeoutMs: 25 })
        .catch((error: unknown) => error)
    expect(writeTimeout).toMatchObject({
        _tag: "OAuthOperationError",
        operation: "oauth.request",
        reason: "timeout",
        outcome: "unknown",
        details: expect.objectContaining({ read: false }),
    })
    expect(errors.isRetryable(writeTimeout)).toBe(false)

    releases.splice(0)
    const controller = new AbortController()
    if (mode === "default") {
        const cancelled = api.request("token", { method: "GET", path: "/cancel" }, { signal: controller.signal })
        await waitUntil(() => releases.length === 1, { message: "Expected cancellable request to start" })
        controller.abort()
        await expect(cancelled).rejects.toMatchObject({ _tag: "CancelledError" })
    } else {
        const cancelled = Effect.runPromiseExit(
            (api.client as NativeOAuthClient).request("token", { method: "GET", path: "/cancel" }),
            { signal: controller.signal },
        )
        await waitUntil(() => releases.length === 1, { message: "Expected cancellable request to start" })
        controller.abort()
        const exit = await cancelled
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    }

    await api.shutdown()
    await expect(api.request("token", { method: "GET", path: "/users/@me" })).rejects.toMatchObject({
        _tag: "ClientClosedError",
        outcome: "notDispatched",
    })
})
