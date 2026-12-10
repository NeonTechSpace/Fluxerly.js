import { createHash } from "node:crypto"
import { inspect as nodeInspect } from "node:util"
import { afterEach, describe, expect, test, vi } from "vitest"
import {
    ConfigurationError,
    MessageError,
    RateLimitError,
    ShardConnectionError,
    createClient,
    describeError,
    errors,
    voiceWaveform,
} from "../../src/index.js"
import {
    createEdgeOAuthClient,
    createEdgeRestClient,
    createEdgeWebhookClient,
    discoverEdgeInstance,
    parseFluxerMarkdown,
    renderCard,
    resolveMentions,
    type EdgeFetch,
} from "../../src/edge.js"
import { parseWebhookUrl } from "../../src/webhooks.js"
import { isRetryableSdkError, ownRetryAfterMs } from "../../src/internal/logging.js"
import { maskDetails, maskPayload, maskText, maskValue } from "../../src/internal/masking.js"
import { coordinatorRouteParameters, rateRoute, routeTemplate } from "../../src/internal/rate-limits.js"
import {
    createHttpRateLimitCoordinator,
    createRateLimitCoordinatorServer,
    type RateLimitAcquireRequest,
    type RateLimitCoordinator,
    type RateLimitReport,
} from "../../src/rate-limit-coordinator.js"
import { hostedDiscoveryDocument } from "../support/hosted-discovery.js"
import { fixtureHost } from "../support/loopback.js"
import { expectErr, settle } from "../support/settle.js"

const discoveryUrl = "https://fluxer.com/.well-known/fluxer"

afterEach(() => {
    vi.restoreAllMocks()
})

describe("R1-B1: Markdown parser and mention resolver linear-time DoS guards", () => {
    test("parses unmatched underscores followed by long backtick runs in well under 250 ms", () => {
        const hostile = " _a".repeat(666) + "`".repeat(2_000)
        // Warm up JIT before measuring adversarial scan latency
        parseFluxerMarkdown(" _a```")
        const start = performance.now()
        const ast = parseFluxerMarkdown(hostile)
        const elapsed = performance.now() - start
        expect(elapsed).toBeLessThan(250)
        expect(ast).toEqual([{ type: "text", value: hostile }])
    })

    test("resolves mentions with huge unmatched backtick and angle-bracket runs in well under 250 ms", () => {
        const backticks = `<${"`".repeat(20_000)}`
        resolveMentions("<@1> `code`", { users: { "1": "alice" } })
        const startTicks = performance.now()
        expect(resolveMentions(backticks, {})).toBe(backticks)
        expect(performance.now() - startTicks).toBeLessThan(250)

        const angles = "<".repeat(20_000)
        const startAngles = performance.now()
        expect(resolveMentions(angles, {})).toBe(angles)
        expect(performance.now() - startAngles).toBeLessThan(250)
    })

    test("avoids quadratic scans on repeated unmatched formatting delimiters while preserving valid formatting", () => {
        const payloads = [
            " _a".repeat(5_000),
            " *a ".repeat(5_000),
            " **a".repeat(1) + " _b".repeat(5_000),
            "```a" + "`".repeat(10_000),
            "<".repeat(10_000) + "a".repeat(5_000) + ">",
        ]
        for (const payload of payloads) {
            const start = performance.now()
            const ast = parseFluxerMarkdown(payload)
            expect(performance.now() - start).toBeLessThan(250)
            expect(ast.length).toBeGreaterThan(0)
        }

        // Valid nested Markdown, code blocks and mentions remain unaffected
        expect(parseFluxerMarkdown("**bold _italic_** `code` ```ts\nconst x = 1\n```")).toEqual([
            {
                type: "bold",
                children: [
                    { type: "text", value: "bold " },
                    { type: "italic", children: [{ type: "text", value: "italic" }] },
                ],
            },
            { type: "text", value: " " },
            { type: "inlineCode", code: "code" },
            { type: "text", value: " " },
            { type: "codeBlock", language: "ts", code: "const x = 1" },
        ])
        expect(resolveMentions("Hi <@123> and `<@123>` and ```<@123>```", { users: { "123": "neonsy" } })).toBe(
            "Hi @neonsy and `<@123>` and ```<@123>```",
        )
    })
})

describe("R1-B2: Edge client path traversal, allowInsecure, headers, abort race, redirects and webhook payloads", () => {
    test("rejects encoded path traversal, empty segments, encoded slashes and invalid percent escapes", async () => {
        const mockFetch: EdgeFetch = async () => Response.json({ ok: true })
        const rest = createEdgeRestClient({ fetch: mockFetch })
        const badPaths = [
            "/channels/.%2e/secret",
            "/channels/%2e./secret",
            "/channels/%2E%2E/secret",
            "/channels/%2e/secret",
            "/channels/./secret",
            "/channels/../secret",
            "/channels//secret",
            "/channels/123/",
            "/channels/123%2f456",
            "/channels/123%5c456",
            "/channels/123%ZZ",
            "/channels/123%",
            "/channels/123?bad=%GG",
            "//evil.example/api/v1/users",
            "/channels/123\\..\\secret",
            "/channels/123#frag",
            "/",
            "/?a=1",
        ]
        for (const path of badPaths) {
            const result = await rest.request("GET", path)
            expect(result, `expected invalid_input for ${path}`).toMatchObject({ ok: false, code: "invalid_input" })
        }

        // Legitimate paths with query parameters and percent-encoded non-slash values still work
        const good = await rest.request("GET", "/channels/123/messages?limit=10")
        expect(good).toMatchObject({ ok: true, status: 200, data: { ok: true } })
    })

    test("rejects http:// base URLs by default and permits them only with explicit allowInsecure: true", () => {
        const insecureEndpoints = {
            endpoints: {
                ...hostedDiscoveryDocument.endpoints,
                apiPublic: "http://localhost:8080/api",
                gateway: "ws://localhost:8080/gateway",
                media: "http://localhost:8080/media",
                staticCdn: "http://localhost:8080/static",
                webapp: "http://localhost:8080",
                invite: "http://localhost:8080/invite",
            },
        }

        expect(() => createEdgeRestClient({ apiBaseUrl: "http://localhost:8080/api/v1" })).toThrow(ConfigurationError)
        expect(() => createEdgeRestClient({ instance: insecureEndpoints })).toThrow(ConfigurationError)
        expect(() => createEdgeRestClient({ allowInsecure: "yes" as never })).toThrow(ConfigurationError)
        expect(
            createEdgeRestClient({ apiBaseUrl: "http://localhost:8080/api/v1", allowInsecure: true }).apiBaseUrl,
        ).toBe("http://localhost:8080/api/v1")

        expect(() => createEdgeOAuthClient({ clientId: "100", apiBaseUrl: "http://localhost:8080/api/v1" })).toThrow(
            ConfigurationError,
        )
        expect(() => createEdgeOAuthClient({ clientId: "100", webappUrl: "http://localhost:8080" })).toThrow(
            ConfigurationError,
        )
        expect(() => createEdgeOAuthClient({ clientId: "100", instance: insecureEndpoints })).toThrow(
            ConfigurationError,
        )
        expect(() => createEdgeOAuthClient({ clientId: "100", allowInsecure: 1 as never })).toThrow(ConfigurationError)
        expect(
            createEdgeOAuthClient({
                clientId: "100",
                apiBaseUrl: "http://localhost:8080/api/v1",
                webappUrl: "http://localhost:8080",
                allowInsecure: true,
            }),
        ).toBeDefined()

        expect(() =>
            createEdgeWebhookClient({ id: "100", token: "tok_123", apiBaseUrl: "http://localhost:8080/api/v1" }),
        ).toThrow(ConfigurationError)
        expect(() => createEdgeWebhookClient({ id: "100", token: "tok_123", instance: insecureEndpoints })).toThrow(
            ConfigurationError,
        )
        expect(() => createEdgeWebhookClient({ id: "100", token: "tok_123", allowInsecure: "true" as never })).toThrow(
            ConfigurationError,
        )
        expect(
            createEdgeWebhookClient({
                id: "100",
                token: "tok_123",
                apiBaseUrl: "http://localhost:8080/api/v1",
                allowInsecure: true,
            }).id,
        ).toBe("100")
    })

    test("blocks Authorization, Cookie, and Content-Type with body while normalizing header keys to lowercase", async () => {
        const rawHeaderRecords: Record<string, string>[] = []
        const mockFetch: EdgeFetch = async (_url, init) => {
            rawHeaderRecords.push({ ...(init.headers as Record<string, string>) })
            return Response.json({ ok: true })
        }
        const rest = createEdgeRestClient({ token: "bot_tok", fetch: mockFetch })

        for (const badHeaders of [
            { Authorization: "Bot spoofed" },
            { authorization: "Bearer spoofed" },
            { Cookie: "session=hijack" },
            { cookie: "session=hijack" },
        ]) {
            expect(await rest.request("GET", "/users/@me", { headers: badHeaders })).toMatchObject({
                ok: false,
                code: "invalid_input",
            })
        }

        expect(
            await rest.request("POST", "/channels/1/messages", {
                body: { content: "hi" },
                headers: { "Content-Type": "text/plain" },
            }),
        ).toMatchObject({ ok: false, code: "invalid_input" })

        expect(
            await rest.request("POST", "/channels/1/messages", {
                body: { content: "hi" },
                headers: { "content-type": "text/plain" },
            }),
        ).toMatchObject({ ok: false, code: "invalid_input" })

        const ok = await rest.request("POST", "/channels/1/messages", {
            body: { content: "hi" },
            headers: { "X-Audit-Log-Reason": "Cleanup" },
        })
        expect(ok.ok).toBe(true)
        expect(rawHeaderRecords).toHaveLength(1)
        const sent = rawHeaderRecords[0]!
        expect(sent["x-audit-log-reason"]).toBe("Cleanup")
        expect(sent["X-Audit-Log-Reason"]).toBeUndefined()
        expect(sent.authorization).toBe("Bot bot_tok")
        expect(sent.Authorization).toBeUndefined()
        expect(sent["content-type"]).toBe("application/json")
        expect(sent["Content-Type"]).toBeUndefined()
    })

    test("aborts stalled response streams promptly on timeout and caller abort and cancels the stream", async () => {
        let cancelCount = 0
        const stalledFetch: EdgeFetch = async () =>
            new Response(
                new ReadableStream<Uint8Array>({
                    cancel() {
                        cancelCount += 1
                    },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
            )

        const rest = createEdgeRestClient({ fetch: stalledFetch })
        const startTimeout = performance.now()
        const timedOut = await rest.request("GET", "/users/@me", { timeoutMs: 30 })
        expect(timedOut).toMatchObject({ ok: false, status: 0, code: "timeout" })
        expect(performance.now() - startTimeout).toBeLessThan(1_000)

        const controller = new AbortController()
        setTimeout(() => controller.abort(), 25)
        const startAbort = performance.now()
        const aborted = await rest.request("GET", "/users/@me", { timeoutMs: 5_000, signal: controller.signal })
        expect(aborted).toMatchObject({ ok: false, status: 0, code: "aborted" })
        expect(performance.now() - startAbort).toBeLessThan(1_000)
        expect(cancelCount).toBe(2)
    })

    test("blocks HTTPS to HTTP discovery redirect downgrades even when allowInsecure is true", async () => {
        const directDowngrade = await discoverEdgeInstance("https://origin.example", {
            allowInsecure: true,
            fetch: async () =>
                new Response(null, {
                    status: 302,
                    headers: { location: "http://origin.example/.well-known/fluxer" },
                }),
        })
        expect(directDowngrade).toMatchObject({ ok: false, status: 302, code: "redirect_blocked" })

        const upgradeThenDowngrade = await discoverEdgeInstance("http://origin.example", {
            allowInsecure: true,
            fetch: async (url) => {
                if (url === "http://origin.example/.well-known/fluxer") {
                    return new Response(null, {
                        status: 302,
                        headers: { location: "https://origin.example/.well-known/fluxer" },
                    })
                }
                return new Response(null, {
                    status: 302,
                    headers: { location: "http://origin.example/.well-known/fluxer" },
                })
            },
        })
        expect(upgradeThenDowngrade).toMatchObject({ ok: false, status: 302, code: "redirect_blocked" })
    })

    test("validates webhook send and editMessage fields and unserializable JSON without throwing TypeError", async () => {
        const mockFetch: EdgeFetch = async () => Response.json({ ok: true })
        const webhook = createEdgeWebhookClient({ id: "100", token: "tok_abc", fetch: mockFetch })

        const circular: Record<string, unknown> = {}
        circular.self = circular

        const badSends: unknown[] = [
            { content: "hi", embeds: "not-an-array" },
            { content: "hi", embeds: [null] },
            { content: "hi", embeds: [{ title: "ok", fields: "not-an-array" }] },
            { content: "hi", appliedTagIds: "not-an-array" },
            { content: "hi", appliedTagIds: [123] },
            { content: "hi", allowedMentions: "not-an-object" },
            { content: "hi", allowedMentions: { users: 123 } },
            { content: "hi", allowedMentions: { roles: [42] } },
            { content: "hi", flags: 1n },
            { content: "hi", embeds: [{ title: circular }] },
        ]
        for (const payload of badSends) {
            const res = await webhook.send(payload as never)
            expect(res).toMatchObject({ ok: false, status: 0, code: "invalid_input" })
        }

        const badEdits: unknown[] = [
            { content: "edit", embeds: 42 },
            { content: "edit", embeds: [undefined] },
            { content: "edit", allowedMentions: null },
            { content: "edit", allowedMentions: { users: "not-array" } },
            { content: "edit", flags: 1n },
            { content: "edit", embeds: [{ title: circular }] },
        ]
        for (const payload of badEdits) {
            const res = await webhook.editMessage("700", payload as never)
            expect(res).toMatchObject({ ok: false, status: 0, code: "invalid_input" })
        }
    })
})

describe("R1-B3: Pure-JS voiceWaveform Base64 encoding without Buffer", () => {
    test("matches Buffer Base64 identically when globalThis.Buffer is undefined across all padding remainders", () => {
        const cases: ReadonlyArray<readonly [Float32Array, number]> = [
            [new Float32Array(0), 48_000],
            [Float32Array.from([0.5, -0.25, 1]), 2],
            [Float32Array.from({ length: 1_800 }, (_, i) => Math.sin(i * 0.25)), 8_000],
            [Float32Array.from({ length: 1_900 }, (_, i) => Math.cos(i * 0.19)), 8_000],
            [Float32Array.from({ length: 2_000 }, (_, i) => Math.sin(i * 0.13)), 8_000],
        ]
        const expectedWithBuffer = cases.map(([samples, rate]) => voiceWaveform(samples, rate))

        const savedBuffer = globalThis.Buffer
        try {
            ;(globalThis as { Buffer: unknown }).Buffer = undefined
            expect(globalThis.Buffer).toBeUndefined()
            for (let index = 0; index < cases.length; index += 1) {
                const [samples, rate] = cases[index]!
                expect(voiceWaveform(samples, rate)).toEqual(expectedWithBuffer[index])
            }
        } finally {
            ;(globalThis as { Buffer: unknown }).Buffer = savedBuffer
        }
    })
})

describe("R1-B4: Redact stream_key and invite_code secrets in routeTemplate and coordinator RPCs", () => {
    test("routeTemplate redacts stream keys to :stream and coordinatorRouteParameters hashes sensitive parameters", () => {
        expect(routeTemplate("/streams/secret-stream-key/preview")).toBe("/streams/:stream/preview")
        expect(routeTemplate("/streams/20%3A30%3Asecret/stream")).toBe("/streams/:stream/stream")
        expect(routeTemplate("/streams/123456789/preview")).toBe("/streams/:stream/preview")
        expect(routeTemplate("/invites/secret-invite-code")).toBe("/invites/:code")

        const inviteRoute = rateRoute("GET", "/invites/secret-invite-code", "invites")
        const sanitizedInvite = coordinatorRouteParameters(inviteRoute.parameters)
        expect(sanitizedInvite.invite_code).toMatch(/^h:[0-9a-f]{32}$/)
        expect(sanitizedInvite.invite_code).not.toContain("secret-invite-code")

        const streamRouteEncoded = rateRoute("GET", "/streams/20%3A30%3Asecret/preview", "streams")
        const streamRouteRaw = rateRoute("GET", "/streams/20:30:secret/preview", "streams")
        const streamRouteOther = rateRoute("GET", "/streams/20:30:other/preview", "streams")
        const sanitizedEncoded = coordinatorRouteParameters(streamRouteEncoded.parameters)
        const sanitizedRaw = coordinatorRouteParameters(streamRouteRaw.parameters)
        const sanitizedOther = coordinatorRouteParameters(streamRouteOther.parameters)
        expect(sanitizedEncoded.stream_key).toMatch(/^h:[0-9a-f]{32}$/)
        expect(sanitizedEncoded.stream_key).toBe(sanitizedRaw.stream_key)
        expect(sanitizedEncoded.stream_key).not.toBe(sanitizedOther.stream_key)
        expect(sanitizedEncoded.stream_key).not.toContain("secret")
    })

    test("never transmits raw invite_code or stream_key to coordinator while preserving per-resource bucket sharing", async () => {
        const inviteSecret = "super_secret_invite_code_99"
        const streamSecret = "20:30:super_secret_stream_key"
        const seenAcquires: RateLimitAcquireRequest[] = []
        const seenReports: RateLimitReport[] = []

        const spyCoordinator: RateLimitCoordinator = {
            async acquire(req) {
                seenAcquires.push(req)
                return { delayMs: 0 }
            },
            async report(obs) {
                seenReports.push(obs)
            },
        }

        await using client = createClient({
            token: "fixture-only-not-a-credential",
            rest: { rateLimitCoordinator: spyCoordinator, coordinatorTimeoutMs: 500 },
            transport: {
                fetch: async (target) => {
                    if (target === discoveryUrl) return Response.json(hostedDiscoveryDocument)
                    return Response.json({ ok: true })
                },
            },
        })
        await settle(client.instance.resolve())
        await settle(client.rest.request({ method: "GET", path: `/invites/${inviteSecret}` }))
        await settle(
            client.rest.request({
                method: "GET",
                path: `/streams/${encodeURIComponent(streamSecret)}/preview`,
            }),
        )

        expect(seenAcquires).toHaveLength(2)
        expect(seenReports).toHaveLength(2)
        const serialized = JSON.stringify({ seenAcquires, seenReports })
        expect(serialized).not.toContain(inviteSecret)
        expect(serialized).not.toContain("super_secret_stream_key")
        expect(serialized).not.toContain(encodeURIComponent(streamSecret))
        expect(seenAcquires[0]!.parameters.invite_code).toMatch(/^h:[0-9a-f]{32}$/)
        expect(seenReports[0]!.parameters.invite_code).toMatch(/^h:[0-9a-f]{32}$/)
        expect(seenAcquires[1]!.parameters.stream_key).toMatch(/^h:[0-9a-f]{32}$/)
        expect(seenReports[1]!.parameters.stream_key).toMatch(/^h:[0-9a-f]{32}$/)
        expect(seenAcquires[1]!.routeTemplate).toBe("/streams/:stream/preview")

        // Verify two hosts still isolate and share per-invite buckets through the real HTTP sidecar
        const inviteBucketHash = createHash("sha256").update("invite:read::invite_code").digest("hex").slice(0, 16)
        await using server = createRateLimitCoordinatorServer({ host: await fixtureHost() })
        const url = await server.start()
        let host2Calls = 0
        await using host1 = createClient({
            token: "fixture-only-not-a-credential",
            rest: {
                rateLimitCoordinator: createHttpRateLimitCoordinator({ url, timeoutMs: 500 }),
                coordinatorTimeoutMs: 500,
            },
            transport: {
                fetch: async (target) => {
                    if (target === discoveryUrl) return Response.json(hostedDiscoveryDocument)
                    return new Response(JSON.stringify({ retry_after: 0.5, global: false }), {
                        status: 429,
                        headers: {
                            "retry-after": "0.5",
                            "x-ratelimit-bucket": inviteBucketHash,
                            "x-ratelimit-limit": "5",
                            "x-ratelimit-remaining": "0",
                            "x-ratelimit-reset-after": "0.5",
                        },
                    })
                },
            },
        })
        await using host2 = createClient({
            token: "fixture-only-not-a-credential",
            rest: {
                rateLimitCoordinator: createHttpRateLimitCoordinator({ url, timeoutMs: 500 }),
                coordinatorTimeoutMs: 500,
            },
            transport: {
                fetch: async (target) => {
                    if (target === discoveryUrl) return Response.json(hostedDiscoveryDocument)
                    host2Calls += 1
                    return Response.json({ ok: true })
                },
            },
        })
        await settle(host1.instance.resolve())
        await settle(host2.instance.resolve())

        const limited = await expectErr(
            host1.rest.request({ method: "GET", path: `/invites/${inviteSecret}`, timeoutMs: 100 }),
        )
        expect(limited).toMatchObject({ reason: "rateLimit" })
        await vi.waitFor(async () => {
            const health = (await (await fetch(`${url}/health`)).json()) as { buckets: number }
            expect(health.buckets).toBeGreaterThanOrEqual(1)
        })

        // Same invite code is paused on host2 without hitting Fluxer
        const pausedSame = await expectErr(
            host2.rest.request({ method: "GET", path: `/invites/${inviteSecret}`, timeoutMs: 100 }),
        )
        expect(pausedSame).toMatchObject({ reason: "rateLimit", outcome: "notDispatched" })
        expect(host2Calls).toBe(0)

        // Different invite code is NOT paused on host2
        const allowedOther = await settle(
            host2.rest.request<{ ok: boolean }>({
                method: "GET",
                path: "/invites/different-invite-code",
                timeoutMs: 500,
            }),
        )
        expect(allowedOther.body).toEqual({ ok: true })
        expect(host2Calls).toBe(1)
    })
})

describe("R1-B5: parseWebhookUrl rejects backslash authority/path bypasses", () => {
    test("rejects backslashes anywhere in the URL without leaking the webhook token", () => {
        const secret = "webhook_backslash_secret_token_99"
        const bypasses = [
            `https://fluxer.com\\api\\webhooks\\100\\${secret}`,
            `https://fluxer.com\\api\\v1\\..\\webhooks\\100\\${secret}`,
            `https://evil.example\\@fluxer.com/api/webhooks/100/${secret}`,
            `https:/fluxer.com/api/webhooks/100/${secret}`,
        ]
        for (const candidate of bypasses) {
            let caught: unknown
            try {
                parseWebhookUrl(candidate)
            } catch (error) {
                caught = error
            }
            expect(caught, `expected ConfigurationError for ${candidate}`).toBeInstanceOf(ConfigurationError)
            expect((caught as ConfigurationError).message).not.toContain(secret)
        }
    })
})

describe("R1-B6: renderCardAsText prevents Markdown link injection and validates card.url", () => {
    test("omits unsafe URLs and escapes brackets and backslashes in linked titles", () => {
        for (const unsafeUrl of [
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "https://example.com/a) [evil](https://evil.test",
            "https://example.com/a\n[evil](https://evil.test)",
            "https://example.com/with space",
            "https://user:pass@example.com/secret",
        ]) {
            const rendered = renderCard({ title: "Status", url: unsafeUrl }, { mode: "text" })
            expect(rendered.messages[0]!.content).toBe("**Status**")
        }

        const escaped = renderCard(
            { title: "Click](https://evil.test) [here \\]", url: "https://fluxer.com/status" },
            { mode: "text" },
        )
        expect(escaped.messages[0]!.content).toBe(
            "[**Click\\](https://evil.test) \\[here \\\\\\]**](https://fluxer.com/status)",
        )
    })
})

describe("R1-B7: errors.ts and error-tools.ts survive throwing getters, circular shards and mask hints", () => {
    test("errors.inspect, classifyWrite and outcome never throw on throwing getters or hostile proxies", () => {
        const throwingOutcome = new MessageError({ reason: "network", outcome: "unknown" })
        Object.defineProperty(throwingOutcome, "outcome", {
            get() {
                throw new Error("boom outcome")
            },
        })
        expect(() => errors.outcome(throwingOutcome)).not.toThrow()
        expect(errors.outcome(throwingOutcome)).toBeUndefined()
        expect(() => errors.inspect(throwingOutcome)).not.toThrow()
        expect(() => errors.classifyWrite(throwingOutcome)).not.toThrow()

        // Proxy that passes the first FluxerlyError prototype check then throws on subsequent checks
        let protoCalls = 0
        const flakyProxy = new Proxy(new ConfigurationError("token", "Bad token"), {
            getPrototypeOf(target) {
                protoCalls += 1
                if (protoCalls > 2) throw new Error("hostile prototype")
                return Object.getPrototypeOf(target)
            },
        })
        expect(() => errors.inspect(flakyProxy)).not.toThrow()
        expect(() => errors.classifyWrite(flakyProxy)).not.toThrow()
    })

    test("util.inspect and errors helpers survive circular ShardConnectionError and throwing getters", () => {
        const shard = new ShardConnectionError(0, new RateLimitError("gateway", 1_000))
        Object.defineProperty(shard, "failure", { value: shard, configurable: true })

        expect(() => nodeInspect(shard)).not.toThrow()
        expect(nodeInspect(shard)).toContain("ShardConnectionError [connection.shard]:")
        expect(() => errors.inspect(shard)).not.toThrow()
        expect(() => errors.status(shard)).not.toThrow()
        expect(() => errors.reason(shard)).not.toThrow()
        expect(() => errors.isMissingPermissions(shard)).not.toThrow()
        expect(() => errors.isRateLimited(shard)).not.toThrow()

        const hostileInspect = new ConfigurationError("token", "Invalid")
        Object.defineProperty(hostileInspect, "message", {
            get() {
                throw new Error("boom message")
            },
        })
        const output = nodeInspect(hostileInspect)
        expect(output).toContain("ConfigurationError")
        expect(output).toContain("[uninspectable error]")
    })

    test("toJSON masks credentials in hint and survives a throwing cause getter", () => {
        const secretHint = "Use Authorization: Bearer hint-secret-canary-1234567890"
        const err = new ConfigurationError("token", "Invalid token", { hint: secretHint })
        Object.defineProperty(err, "cause", {
            get() {
                throw new Error("cause exploded")
            },
            configurable: true,
        })
        const json = err.toJSON()
        expect(json.hint).toBeDefined()
        expect(json.hint).not.toContain("hint-secret-canary-1234567890")
        expect(json.hint).toContain("[redacted]")
        expect("cause" in json).toBe(false)
    })
})

describe("R1-B8: masking.ts caps huge sparse and dense arrays cleanly in JSON mode", () => {
    test("bounds 10M-index sparse arrays and huge dense arrays in maskDetails and maskPayload", () => {
        const sparse: unknown[] = []
        sparse[10_000_000] = "secret-far-away"

        const startDetails = performance.now()
        const details = maskDetails({ sparse })
        expect(performance.now() - startDetails).toBeLessThan(200)
        expect(JSON.stringify(details)).toContain("[truncated]")
        expect(JSON.stringify(details)).not.toContain("secret-far-away")

        const startPayload = performance.now()
        const payload = maskPayload({ sparse })
        expect(performance.now() - startPayload).toBeLessThan(200)
        expect(payload).not.toContain("secret-far-away")

        const dense = new Array<number>(500_000).fill(1)
        const startDense = performance.now()
        const denseDetails = maskDetails({ dense })
        expect(performance.now() - startDense).toBeLessThan(200)
        expect(JSON.stringify(denseDetails)).toContain("[truncated]")

        // Sparse entry pair arrays still mask credentials without crashing on holes
        const sparsePairs: unknown[] = []
        sparsePairs[0] = ["note", "ok"]
        sparsePairs[2] = ["password", "sparse-secret-canary"]
        const maskedPairs = maskDetails({ pairs: sparsePairs })
        expect(JSON.stringify(maskedPairs)).not.toContain("sparse-secret-canary")
        expect(JSON.stringify(maskedPairs)).toContain("[redacted]")
    })
})

describe("R2-A: Round 2 security, rate-limit, masking, Markdown, card, error and edge hardening", () => {
    test("H1: redacts gift codes, webhook tokens and caller REST secrets in rateRoute, coordinator RPCs and masking", async () => {
        const giftSecret = "GIFT_SECRET_CANARY_99"
        const webhookSecret = "webhook_token_canary_99"
        const mfaSecret = "MFA_SECRET_CANARY_99"

        const giftRoute = rateRoute("GET", `/gifts/${giftSecret}`, "gifts")
        expect(giftRoute.key).not.toContain(giftSecret)
        expect(giftRoute.endpoint).not.toContain(giftSecret)
        expect(giftRoute.provisional).not.toContain(giftSecret)

        const directWebhook = rateRoute("POST", `/webhooks/123456/${webhookSecret}/messages/1`, "123456")
        const sdkWebhook = rateRoute("POST", "/messages/1", "123456", undefined, "123456")
        const githubWebhook = rateRoute("POST", "/github", "123456", undefined, "123456")
        expect(directWebhook.key).not.toContain(webhookSecret)
        expect(directWebhook.endpoint).not.toContain(webhookSecret)
        expect(directWebhook.provisional).not.toContain(webhookSecret)
        expect(directWebhook.key).toBe(sdkWebhook.key)
        expect(sdkWebhook.key).not.toBe(githubWebhook.key)
        expect(routeTemplate(`/gifts/123456`)).toBe("/gifts/:code")

        const seenAcquires: RateLimitAcquireRequest[] = []
        const seenReports: RateLimitReport[] = []
        const coordinator: RateLimitCoordinator = {
            async acquire(req) {
                seenAcquires.push(req)
                return { delayMs: 0 }
            },
            async report(obs) {
                seenReports.push(obs)
            },
        }
        await using client = createClient({
            token: "fixture-only-not-a-credential",
            rest: { rateLimitCoordinator: coordinator, coordinatorTimeoutMs: 500 },
            transport: {
                fetch: async (target) => {
                    if (target === discoveryUrl) return Response.json(hostedDiscoveryDocument)
                    if (target.includes("/gifts/")) {
                        return Response.json({
                            code: giftSecret,
                            duration_type: "months",
                            duration_quantity: 1,
                            redeemed: false,
                            created_by: null,
                            rules: { recipient: null, guild: null, non_premium_only: false },
                            expired: false,
                        })
                    }
                    return Response.json({ ok: true })
                },
            },
        })
        await settle(client.instance.resolve())
        await settle(client.rest.request({ method: "GET", path: `/auth/mfa/${mfaSecret}` }))
        await settle(client.gifts.fetch(giftSecret))

        const serialized = JSON.stringify({ seenAcquires, seenReports })
        expect(serialized).not.toContain(mfaSecret)
        expect(serialized).not.toContain(giftSecret)
        expect(seenAcquires[0]!.routeTemplate).toBe("/auth/mfa/:value")
        expect(seenAcquires[1]!.routeTemplate).toBe("/gifts/:code")

        // maskText redacts /gifts/... and /streams/... while keeping route templates and docs URLs readable
        expect(maskText(`GET https://fluxer.com/api/v1/gifts/${giftSecret} failed`)).toBe(
            "GET https://fluxer.com/api/v1/gifts/[redacted] failed",
        )
        expect(maskText("GET /streams/20%3A30%3Asecret_stream/preview failed")).toBe(
            "GET /streams/[redacted]/preview failed",
        )
        expect(maskText("GET /streams/20:30:secret_stream/preview failed")).toBe(
            "GET /streams/[redacted]/preview failed",
        )
        expect(maskText("GET /gifts/:code returned 200")).toBe("GET /gifts/:code returned 200")
        expect(maskText("GET /streams/:stream/preview returned 200")).toBe("GET /streams/:stream/preview returned 200")
        expect(maskText("https://docs.fluxer.com/http-api/gifts/#get-gift")).toBe(
            "https://docs.fluxer.com/http-api/gifts/#get-gift",
        )

        // maskPayload / maskValue / maskDetails / maskText mask gift codes by route and by gift payload shape
        expect(maskPayload({ code: giftSecret }, [], 65_536, "/gifts/:code")).not.toContain(giftSecret)
        const wireGift = { code: giftSecret, duration_type: "months", redeemed: false }
        const decodedGift = { code: giftSecret, durationType: "months", redeemed: true }
        expect(maskPayload(wireGift)).not.toContain(giftSecret)
        expect(maskValue(wireGift)).not.toContain(giftSecret)
        expect(JSON.stringify(maskDetails(wireGift))).not.toContain(giftSecret)
        expect(maskText(JSON.stringify(wireGift))).not.toContain(giftSecret)
        expect(maskPayload(decodedGift)).not.toContain(giftSecret)
        expect(maskValue(decodedGift)).not.toContain(giftSecret)
    })

    test("M2 + L3: keeps URL trimming and nested backticks linear, skips escaped mentions and bounds ***", () => {
        parseFluxerMarkdown("https://example.com/a)")
        const hostileParens = `https://example.com/a${")".repeat(2_000)}`
        const startUrl = performance.now()
        const urlAst = parseFluxerMarkdown(hostileParens)
        expect(performance.now() - startUrl).toBeLessThan(250)
        expect(urlAst[0]).toEqual({ type: "link", href: "https://example.com/a", label: "https://example.com/a" })

        const hostileBrackets = `https://example.com/a${"]".repeat(2_000)}`
        const startBrackets = performance.now()
        const bracketAst = parseFluxerMarkdown(hostileBrackets)
        expect(performance.now() - startBrackets).toBeLessThan(250)
        expect(bracketAst[0]).toEqual({ type: "link", href: "https://example.com/a", label: "https://example.com/a" })

        const nestedBackticks = `${"**".repeat(16)}${Array.from({ length: 80 }, (_, index) => "`".repeat(index + 1)).join(" ")}${"**".repeat(16)}`
        const startTicks = performance.now()
        const tickAst = parseFluxerMarkdown(nestedBackticks)
        expect(performance.now() - startTicks).toBeLessThan(250)
        expect(tickAst.length).toBeGreaterThan(0)

        // Escaped mentions stay intact while escaped backslashes and escaped backticks allow real mentions
        expect(resolveMentions("\\<@123> \\\\<@123> \\`<@123>`", { users: { "123": "alice" } })).toBe(
            "\\<@123> \\\\@alice \\`@alice`",
        )

        // Whitespace boundary applies consistently to ***
        expect(parseFluxerMarkdown("*** foo ***").some((n) => n.type === "italic")).toBe(false)
        expect(parseFluxerMarkdown("*** foo***").some((n) => n.type === "italic")).toBe(false)
        expect(parseFluxerMarkdown("***foo ***").some((n) => n.type === "italic")).toBe(false)
        expect(parseFluxerMarkdown("***foo bar***")).toEqual([
            { type: "bold", children: [{ type: "italic", children: [{ type: "text", value: "foo bar" }] }] },
        ])
    })

    test("M3: hardens renderCardAsText URL/image/label handling and validates card field types with ConfigurationError", () => {
        for (const unsafeUrl of [
            "https://example.com\\evil",
            "https://example.com/`evil`",
            'https://example.com/"evil"',
        ]) {
            expect(renderCard({ title: "Status", url: unsafeUrl }, { mode: "text" }).messages[0]!.content).toBe(
                "**Status**",
            )
        }

        // Multiline linked titles collapse CR/LF to spaces
        const multiline = renderCard({ title: "Line 1\r\nLine 2\nLine 3", url: "https://fluxer.com" }, { mode: "text" })
        expect(multiline.messages[0]!.content).toBe("[**Line 1 Line 2 Line 3**](https://fluxer.com/)")

        // card.image validates via safeCardMarkdownUrl in text mode
        expect(
            renderCard({ title: "Status", image: "javascript:alert(1)" }, { mode: "text" }).messages[0]!.content,
        ).toBe("**Status**")
        expect(
            renderCard({ title: "Status", image: { url: "https://cdn.example.com/a.png" } }, { mode: "text" })
                .messages[0]!.content,
        ).toBe("**Status**\n\nhttps://cdn.example.com/a.png")
        expect(() => renderCard({ image: "javascript:alert(1)" }, { mode: "text" })).toThrow(ConfigurationError)

        // Invalid field types throw ConfigurationError instead of raw TypeError in both modes
        const sparseFields: unknown[] = []
        sparseFields[1] = { name: "ok", value: "yes" }
        const invalidCards: unknown[] = [
            { title: "ok", author: null },
            { title: "ok", author: { name: 123 } },
            { title: "ok", footer: null },
            { title: "ok", footer: { text: 42 } },
            { title: "ok", image: null },
            { title: "ok", image: { url: 42 } },
            { title: "ok", thumbnail: null },
            { title: "ok", fields: "not-an-array" },
            { title: "ok", fields: sparseFields },
            { title: 123 },
            { description: {} },
            { title: "ok", url: 123 },
            { title: "ok", timestamp: null },
        ]
        for (const bad of invalidCards) {
            expect(() => renderCard(bad as never, { mode: "embed" })).toThrow(ConfigurationError)
            expect(() => renderCard(bad as never, { mode: "text" })).toThrow(ConfigurationError)
        }
    })

    test("M4: guards errorJson, causeOf, errors.match and cyclic ShardConnectionError helpers", () => {
        const hostile = new ConfigurationError("token", "ok")
        for (const prop of ["_tag", "name", "code", "message", "details", "hint", "cause"] as const) {
            Object.defineProperty(hostile, prop, {
                get() {
                    throw new Error(`boom ${prop}`)
                },
                configurable: true,
            })
        }
        expect(() => hostile.toJSON()).not.toThrow()
        const fallbackJson = hostile.toJSON()
        expect(fallbackJson._tag).toBe("FluxerlyError")
        expect(fallbackJson.code).toBe("sdk.unknown")
        expect(fallbackJson.details).toEqual({})

        const coerced = new ConfigurationError("token", "ok")
        Object.defineProperty(coerced, "name", { value: 42, configurable: true })
        Object.defineProperty(coerced, "message", {
            value: { toString: () => "Authorization: Bearer secret-coerced-1234567890" },
            configurable: true,
        })
        const coercedJson = coerced.toJSON()
        expect(coercedJson.name).toBe("42")
        expect(coercedJson.message).not.toContain("secret-coerced-1234567890")
        expect(coercedJson.message).toContain("[redacted]")

        // Forged Effect Cause with throwing or non-iterable reasons
        const causeSymbol = Symbol.for("effect/Cause")
        const throwingCause = {
            [causeSymbol]: causeSymbol,
            get reasons(): unknown {
                throw new Error("reasons exploded")
            },
        }
        const nonIterableCause = { [causeSymbol]: causeSymbol, reasons: null }
        for (const badCause of [throwingCause, nonIterableCause]) {
            expect(() => describeError(badCause)).not.toThrow()
            expect(() => errors.inspect(badCause)).not.toThrow()
            expect(() => errors.isRetryable(badCause)).not.toThrow()
            expect(() => errors.retryAfterMs(badCause)).not.toThrow()
            expect(() => errors.outcome(badCause)).not.toThrow()
            expect(() => errors.status(badCause)).not.toThrow()
            expect(() => errors.reason(badCause)).not.toThrow()
            expect(() => errors.apiCode(badCause)).not.toThrow()
            expect(() => errors.isNotFound(badCause)).not.toThrow()
            expect(() => errors.isMissingPermissions(badCause)).not.toThrow()
            expect(() => errors.isRateLimited(badCause)).not.toThrow()
            expect(() => errors.requiredPermissions(badCause)).not.toThrow()
            expect(() => errors.classifyWrite(badCause)).not.toThrow()
        }

        // errors.match guards throwing _tag getter
        const throwingTag = Object.defineProperty({}, "_tag", {
            get() {
                throw new Error("boom tag")
            },
        }) as ConfigurationError
        expect(errors.match(throwingTag, { ConfigurationError: () => "cfg", _: () => "fallback" })).toBe("fallback")

        // Cyclic ShardConnectionError in logging helpers
        const cyclicA = new ShardConnectionError(0, new RateLimitError("gateway", 1_000))
        const cyclicB = new ShardConnectionError(1, cyclicA as unknown as RateLimitError)
        Object.defineProperty(cyclicA, "cause", { value: cyclicB, configurable: true })
        Object.defineProperty(cyclicA, "failure", { value: cyclicB, configurable: true })
        expect(isRetryableSdkError(cyclicA)).toBe(false)
        expect(ownRetryAfterMs(cyclicA)).toBeUndefined()
        expect(errors.isRetryable(cyclicA)).toBe(false)
        expect(errors.retryAfterMs(cyclicA)).toBeUndefined()
    })

    test("M5 + L1/L2: hardens edge.ts nonce, query, signal, instance, sparse arrays, encoded paths and wedged cancel()", async () => {
        const seenUrls: string[] = []
        const mockFetch: EdgeFetch = async (url) => {
            seenUrls.push(url)
            return Response.json({
                id: "700",
                channel_id: "300",
                content: "ok",
                embeds: [],
            })
        }

        // Invalid instance / endpoints throw ConfigurationError instead of TypeError
        for (const badInstance of [null, 42, {}, { endpoints: null }, { endpoints: { apiPublic: 123 } }]) {
            expect(() => createEdgeRestClient({ instance: badInstance as never })).toThrow(ConfigurationError)
            expect(() => createEdgeOAuthClient({ clientId: "100", instance: badInstance as never })).toThrow(
                ConfigurationError,
            )
            expect(() =>
                createEdgeWebhookClient({ id: "100", token: "tok_123", instance: badInstance as never }),
            ).toThrow(ConfigurationError)
        }

        const rest = createEdgeRestClient({ fetch: mockFetch })
        const webhook = createEdgeWebhookClient({ id: "100", token: "tok_123", fetch: mockFetch })
        const oauth = createEdgeOAuthClient({ clientId: "100", fetch: mockFetch })

        // Percent-encoded control chars and double-encoded traversal/separators rejected
        for (const badPath of [
            "/channels/123%00/messages",
            "/channels/123%0a/messages",
            "/channels/123%1F/messages",
            "/channels/123%7f/messages",
            "/channels/%252e%252e/secret",
            "/channels/123%252f456",
            "/channels/123%255c456",
        ]) {
            expect(await rest.request("GET", badPath)).toMatchObject({ ok: false, code: "invalid_input" })
        }

        // Trailing "?" avoids "?&"
        const trailingQ = await rest.request("GET", "/channels/123?", { query: { limit: 10 } })
        expect(trailingQ.ok).toBe(true)
        expect(seenUrls.at(-1)).toBe("https://fluxer.com/api/v1/channels/123?limit=10")

        // Invalid query values / items rejected cleanly without throwing
        const sparseQuery: unknown[] = []
        sparseQuery[1] = "ok"
        for (const badQuery of [
            { a: Symbol("s") },
            { a: { nested: 1 } },
            { a: null },
            { a: [Symbol("s")] },
            { a: sparseQuery },
        ]) {
            expect(await rest.request("GET", "/users/@me", { query: badQuery as never })).toMatchObject({
                ok: false,
                code: "invalid_input",
            })
        }

        // Non-AbortSignal signal rejected across edge operations
        const fakeSignal = { aborted: false } as unknown as AbortSignal
        expect(
            await discoverEdgeInstance("https://fluxer.com", { fetch: mockFetch, signal: fakeSignal }),
        ).toMatchObject({ ok: false, code: "invalid_input" })
        expect(await rest.request("GET", "/users/@me", { signal: fakeSignal })).toMatchObject({
            ok: false,
            code: "invalid_input",
        })
        expect(await oauth.fetchCurrentUser("tok", { signal: fakeSignal })).toMatchObject({
            ok: false,
            code: "invalid_input",
        })
        expect(await webhook.send("hi", { signal: fakeSignal })).toMatchObject({ ok: false, code: "invalid_input" })
        expect(await webhook.fetchMessage("700", { signal: fakeSignal })).toMatchObject({
            ok: false,
            code: "invalid_input",
        })
        expect(await webhook.editMessage("700", "x", { signal: fakeSignal })).toMatchObject({
            ok: false,
            code: "invalid_input",
        })
        expect(await webhook.deleteMessage("700", { signal: fakeSignal })).toMatchObject({
            ok: false,
            code: "invalid_input",
        })

        // Invalid nonce rejected, valid string & safe non-negative int accepted
        for (const badNonce of [Symbol("n"), -1, 1.5, Number.NaN, {}, null, "", "x".repeat(33)]) {
            expect(await webhook.send({ content: "hi", nonce: badNonce as never })).toMatchObject({
                ok: false,
                code: "invalid_input",
            })
        }
        expect((await webhook.send({ content: "hi", nonce: 42 })).ok).toBe(true)
        expect((await webhook.send({ content: "hi", nonce: "corr-1" })).ok).toBe(true)

        // Sparse arrays rejected in embeds, fields, allowedMentions and appliedTagIds
        const sparseEmbeds: unknown[] = []
        sparseEmbeds[1] = { title: "ok" }
        const sparseFields: unknown[] = []
        sparseFields[1] = { name: "n", value: "v" }
        const sparseStrings: unknown[] = []
        sparseStrings[1] = "123"
        for (const payload of [
            { content: "hi", embeds: sparseEmbeds },
            { content: "hi", embeds: [{ title: "ok", fields: sparseFields }] },
            { content: "hi", allowedMentions: { users: sparseStrings } },
            { content: "hi", allowedMentions: { roles: sparseStrings } },
            { content: "hi", appliedTagIds: sparseStrings },
        ]) {
            expect(await webhook.send(payload as never)).toMatchObject({ ok: false, code: "invalid_input" })
        }

        // Wedged or synchronously throwing reader.cancel() does not block abort/timeout
        let wedgedCancelCalled = false
        const wedgedFetch: EdgeFetch = async () =>
            new Response(
                new ReadableStream<Uint8Array>({
                    cancel() {
                        wedgedCancelCalled = true
                        return new Promise<void>(() => {})
                    },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
            )
        const wedgedRest = createEdgeRestClient({ fetch: wedgedFetch })
        const startWedged = performance.now()
        const timedOut = await wedgedRest.request("GET", "/users/@me", { timeoutMs: 25 })
        expect(timedOut).toMatchObject({ ok: false, status: 0, code: "timeout" })
        expect(performance.now() - startWedged).toBeLessThan(1_000)
        expect(wedgedCancelCalled).toBe(true)
    })
})
