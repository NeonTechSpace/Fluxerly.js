import { Effect, Exit, Scope } from "effect"
import { describe, expect, test } from "vitest"
import {
    ConfigurationError,
    createEdgeOAuthClient,
    createEdgeRestClient,
    createEdgeWebhookClient,
    discoverEdgeInstance,
    type EdgeFetch,
    type EdgeRestResponseType,
} from "../../src/edge.js"
import { InstanceResolver, instanceConfiguration } from "../../src/internal/instance.js"
import { hostedDiscoveryDocument } from "../../src/internal/testing/discovery.js"

function discoveryDocWith(endpointsOverride: Record<string, unknown>) {
    return {
        ...hostedDiscoveryDocument,
        endpoints: {
            ...hostedDiscoveryDocument.endpoints,
            ...endpointsOverride,
        },
    }
}

function opaqueRedirectResponse(onCancel: () => void): Response {
    return {
        type: "opaqueredirect",
        status: 0,
        ok: false,
        headers: new Headers({ "x-edge-probe": "1" }),
        body: new ReadableStream<Uint8Array>({
            cancel() {
                onCancel()
            },
        }),
    } as unknown as Response
}

describe("1008.1.0 P1-Edge: redirect manual and opaqueredirect handling", () => {
    test("executeEdgeHttp sends redirect manual and blocks 3xx and opaqueredirect across REST, OAuth, webhook and HEAD", async () => {
        const seenRedirects: Array<RequestRedirect | undefined> = []
        let cancelled = 0
        const redirectFetch: EdgeFetch = async (_url, init) => {
            seenRedirects.push(init.redirect)
            return new Response(
                new ReadableStream<Uint8Array>({
                    cancel() {
                        cancelled += 1
                    },
                }),
                { status: 307, headers: { location: "https://redirect.example/target" } },
            )
        }

        const rest = createEdgeRestClient({ fetch: redirectFetch })
        const oauth = createEdgeOAuthClient({ clientId: "100", fetch: redirectFetch })
        const webhook = createEdgeWebhookClient({ id: "100", token: "tok_abc", fetch: redirectFetch })

        expect(await rest.request("HEAD", "/users/@me")).toMatchObject({
            ok: false,
            status: 307,
            code: "redirect_blocked",
        })
        expect(await oauth.fetchCurrentUser("acc_123")).toMatchObject({
            ok: false,
            status: 307,
            code: "redirect_blocked",
        })
        expect(await webhook.send("hello")).toMatchObject({
            ok: false,
            status: 307,
            code: "redirect_blocked",
        })
        expect(seenRedirects).toEqual(["manual", "manual", "manual"])
        expect(cancelled).toBe(3)

        // Synchronously throwing cancel() on a blocked redirect still returns redirect_blocked cleanly
        const syncThrowRest = createEdgeRestClient({
            fetch: async () =>
                ({
                    type: "basic",
                    status: 302,
                    ok: false,
                    headers: new Headers({ location: "https://redirect.example/next" }),
                    body: {
                        cancel() {
                            throw new Error("cancel failed")
                        },
                    },
                }) as unknown as Response,
        })
        expect(await syncThrowRest.request("GET", "/users/@me")).toMatchObject({
            ok: false,
            status: 302,
            code: "redirect_blocked",
        })
    })

    test("discoverEdgeInstance blocks opaqueredirect with status 0 and cancels response body", async () => {
        let cancelled = false
        const result = await discoverEdgeInstance("https://fluxer.com", {
            fetch: async () =>
                opaqueRedirectResponse(() => {
                    cancelled = true
                }),
        })
        expect(result).toMatchObject({
            ok: false,
            status: 0,
            code: "redirect_blocked",
            headers: { "x-edge-probe": "1" },
        })
        expect(cancelled).toBe(true)
    })

    test("InstanceResolver rejects opaqueredirect as a discovery protocol error", async () => {
        const config = instanceConfiguration({ url: "https://community.example" })
        expect(config).not.toBeInstanceOf(ConfigurationError)
        if (config instanceof ConfigurationError) return
        const scope = Scope.makeUnsafe()
        let cancelled = false
        try {
            const resolver = new InstanceResolver(config, scope, {
                http: async () =>
                    opaqueRedirectResponse(() => {
                        cancelled = true
                    }),
            })
            const exit = await Effect.runPromiseExit(resolver.resolve())
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) {
                const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
                expect(failure?._tag === "Fail" && failure.error).toMatchObject({
                    _tag: "ConnectionError",
                    reason: "protocol",
                })
            }
            expect(cancelled).toBe(true)
        } finally {
            await Effect.runPromise(Scope.close(scope, Exit.void))
        }
    })
})

describe("1008.1.0 P1-Edge: raw URL validation and redirect origin tightening", () => {
    const unsafeHttpUrls = [
        "https://fluxer.com\\api",
        "https://fluxer.com/foo/../bar",
        "https://fluxer.com/./bar",
        "https://fluxer.com/%2e%2e/",
        "https://fluxer.com/%2E%2E/bar",
        "https://fluxer.com/%2e/",
        "https://fluxer.com/.%2e/bar",
        "https://fluxer.com/%2e./bar",
        "https://fluxer.com/api?",
        "https://fluxer.com/api#",
        "https://fluxer.com?",
        "https://fluxer.com#",
    ]

    test("validateBaseUrl rejects backslashes, dot-segments and bare query or fragment across edge clients", () => {
        for (const bad of unsafeHttpUrls) {
            expect(() => createEdgeRestClient({ apiBaseUrl: bad }), bad).toThrow(ConfigurationError)
            expect(() => createEdgeOAuthClient({ clientId: "100", apiBaseUrl: bad }), bad).toThrow(ConfigurationError)
            expect(() => createEdgeOAuthClient({ clientId: "100", webappUrl: bad }), bad).toThrow(ConfigurationError)
            expect(() => createEdgeWebhookClient({ id: "100", token: "tok_abc", apiBaseUrl: bad }), bad).toThrow(
                ConfigurationError,
            )
        }
    })

    test("discoverEdgeInstance rejects raw dot-segments, backslashes and bare ? or # in origin, endpoints and redirects", async () => {
        const mockFetch: EdgeFetch = async () => Response.json(hostedDiscoveryDocument)
        for (const badOrigin of [
            "https://fluxer.com?",
            "https://fluxer.com#",
            "https://fluxer.com/..",
            "https://fluxer.com/.",
            "https://fluxer.com/%2e%2e",
            "https://fluxer.com\\",
            "https:///fluxer.com",
        ]) {
            expect(await discoverEdgeInstance(badOrigin, { fetch: mockFetch }), `origin ${badOrigin}`).toMatchObject({
                ok: false,
                status: 0,
                code: "invalid_input",
            })
        }

        // HTTP discovery endpoints reject backslashes, dot-segments, bare ? and bare #
        for (const badEndpoint of unsafeHttpUrls) {
            const res = await discoverEdgeInstance("https://fluxer.com", {
                fetch: async () => Response.json(discoveryDocWith({ api_public: badEndpoint })),
            })
            expect(res, `api_public ${badEndpoint}`).toMatchObject({ ok: false, code: "invalid_response" })
        }

        // WS gateway endpoints allow non-empty query strings while rejecting bare ?, #, backslashes and dot-segments
        const wsWithQuery = await discoverEdgeInstance("https://fluxer.com", {
            fetch: async () => Response.json(discoveryDocWith({ gateway: "wss://gateway.fluxer.app/?v=1" })),
        })
        expect(wsWithQuery.ok).toBe(true)
        if (wsWithQuery.ok) {
            expect(wsWithQuery.data.endpoints.gateway).toBe("wss://gateway.fluxer.app/?v=1")
        }

        for (const badGateway of [
            "wss://gateway.fluxer.app/?",
            "wss://gateway.fluxer.app?",
            "wss://gateway.fluxer.app/?v=1#",
            "wss://gateway.fluxer.app/#",
            "wss://gateway.fluxer.app/foo/../ws?v=1",
            "wss://gateway.fluxer.app/%2e%2e/ws?v=1",
            "wss://gateway.fluxer.app\\ws",
        ]) {
            const res = await discoverEdgeInstance("https://fluxer.com", {
                fetch: async () => Response.json(discoveryDocWith({ gateway: badGateway })),
            })
            expect(res, `gateway ${badGateway}`).toMatchObject({ ok: false, code: "invalid_response" })
        }

        // Discovery redirects reject backslashes, dot-segments and bare ? or # even when normalized path would match
        for (const badLocation of [
            "https://fluxer.com/foo/../.well-known/fluxer",
            "https://fluxer.com/%2e%2e/.well-known/fluxer",
            "https://fluxer.com/./.well-known/fluxer",
            "/.well-known/../.well-known/fluxer",
            "../.well-known/fluxer",
            "./.well-known/fluxer",
            "https://fluxer.com/.well-known/fluxer?",
            "https://fluxer.com/.well-known/fluxer#",
            "https://fluxer.com\\.well-known\\fluxer",
            "/.well-known/fluxer?",
            "/.well-known/fluxer#",
        ]) {
            const res = await discoverEdgeInstance("https://fluxer.com", {
                fetch: async () => new Response(null, { status: 308, headers: { location: badLocation } }),
            })
            expect(res, `location ${badLocation}`).toMatchObject({
                ok: false,
                status: 308,
                code: "redirect_blocked",
            })
        }
    })

    test("parseAllowedRedirectOrigins accepts only clean http/https origins without credentials, paths, queries or fragments", async () => {
        const okFetch: EdgeFetch = async () => Response.json(hostedDiscoveryDocument)
        for (const valid of ["https://fluxer.com", "https://fluxer.com/", "http://localhost:8080"]) {
            const res = await discoverEdgeInstance("https://fluxer.com", {
                fetch: okFetch,
                allowedRedirectOrigins: [valid],
            })
            expect(res.ok, `expected valid origin ${valid}`).toBe(true)
        }

        for (const bad of [
            "javascript:alert(1)",
            "javascript://comment",
            "ftp://fluxer.com",
            "wss://fluxer.com",
            "https://user:pass@fluxer.com",
            "https://@fluxer.com",
            "https://fluxer.com/api",
            "https://fluxer.com/.well-known/fluxer",
            "https://fluxer.com//",
            "https://fluxer.com/..",
            "https://fluxer.com/.",
            "https://fluxer.com?a=1",
            "https://fluxer.com?",
            "https://fluxer.com#frag",
            "https://fluxer.com#",
            "https://fluxer.com\\",
        ]) {
            const res = await discoverEdgeInstance("https://fluxer.com", {
                fetch: okFetch,
                allowedRedirectOrigins: [bad],
            })
            expect(res, `expected invalid_input for allowedRedirectOrigins entry ${bad}`).toMatchObject({
                ok: false,
                status: 0,
                code: "invalid_input",
            })
        }
    })

    test("internal/instance.ts rejects raw backslashes, dot-segments, bare ?/# while preserving wss query endpoints", async () => {
        for (const badOrigin of [
            "https://fluxer.com?",
            "https://fluxer.com#",
            "https://fluxer.com/..",
            "https://fluxer.com/.",
            "https://fluxer.com/%2e%2e",
            "https://fluxer.com\\",
        ]) {
            expect(instanceConfiguration({ url: badOrigin }), badOrigin).toBeInstanceOf(ConfigurationError)
        }

        const config = instanceConfiguration({ url: "https://community.example" })
        expect(config).not.toBeInstanceOf(ConfigurationError)
        if (config instanceof ConfigurationError) return

        // Valid wss gateway with query parameters still succeeds
        const validScope = Scope.makeUnsafe()
        try {
            const resolver = new InstanceResolver(config, validScope, {
                http: async () => Response.json(discoveryDocWith({ gateway: "wss://gateway.fluxer.app/?v=1" })),
            })
            const resolved = await Effect.runPromise(resolver.resolve())
            expect(resolved.gateway).toBe("wss://gateway.fluxer.app/?v=1")
        } finally {
            await Effect.runPromise(Scope.close(validScope, Exit.void))
        }

        // Malformed endpoints and redirect locations are rejected as protocol errors
        const malformedCases: Array<{
            readonly label: string
            readonly http: EdgeFetch
        }> = [
            {
                label: "api_public dot-segment",
                http: async () => Response.json(discoveryDocWith({ api_public: "https://fluxer.com/a/../api" })),
            },
            {
                label: "api_public bare ?",
                http: async () => Response.json(discoveryDocWith({ api_public: "https://fluxer.com/api?" })),
            },
            {
                label: "gateway bare ?",
                http: async () => Response.json(discoveryDocWith({ gateway: "wss://gateway.fluxer.app/?" })),
            },
            {
                label: "redirect dot-segment",
                http: async () =>
                    new Response(null, {
                        status: 308,
                        headers: { location: "https://community.example/x/../.well-known/fluxer" },
                    }),
            },
            {
                label: "redirect bare #",
                http: async () =>
                    new Response(null, {
                        status: 308,
                        headers: { location: "https://community.example/.well-known/fluxer#" },
                    }),
            },
            {
                label: "redirect backslash",
                http: async () =>
                    new Response(null, {
                        status: 308,
                        headers: { location: "https://community.example\\.well-known\\fluxer" },
                    }),
            },
        ]

        for (const testCase of malformedCases) {
            const scope = Scope.makeUnsafe()
            try {
                const resolver = new InstanceResolver(config, scope, { http: testCase.http })
                const exit = await Effect.runPromiseExit(resolver.resolve())
                expect(Exit.isFailure(exit), testCase.label).toBe(true)
                if (Exit.isFailure(exit)) {
                    const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
                    expect(failure?._tag === "Fail" && failure.error, testCase.label).toMatchObject({
                        _tag: "ConnectionError",
                        reason: "protocol",
                    })
                }
            } finally {
                await Effect.runPromise(Scope.close(scope, Exit.void))
            }
        }
    })
})

describe("1008.1.0 P1-Edge: OAuth token lengths, case-insensitive bearer, optional scope and clientAuthMethod", () => {
    test("keeps state and code capped at 256 while refreshToken and revokeToken accept up to 4096 chars", async () => {
        const mockFetch: EdgeFetch = async (url) => {
            if (url.endsWith("/oauth2/token/revoke")) return new Response(null, { status: 204 })
            if (url.endsWith("/users/@me")) {
                return Response.json({
                    id: "42",
                    username: "neonsy",
                    discriminator: "0001",
                    global_name: "Neonsy",
                    avatar: null,
                    avatar_color: null,
                    bot: false,
                    system: false,
                })
            }
            return Response.json({
                access_token: "acc_123",
                refresh_token: "ref_456",
                token_type: "Bearer",
                expires_in: 3600,
                scope: "identify",
            })
        }
        const oauth = createEdgeOAuthClient({ clientId: "100", clientSecret: "sec", fetch: mockFetch })
        const pkce = oauth.createPkce()

        // state and code remain capped at 256 characters
        expect(() =>
            oauth.authorizeUrl({
                redirectUri: "https://dash.example.com/cb",
                scopes: ["identify"],
                state: "s".repeat(257),
                codeChallenge: pkce.challenge,
            }),
        ).toThrow(ConfigurationError)
        expect(
            await oauth.exchangeCode({
                code: "c".repeat(257),
                redirectUri: "https://dash.example.com/cb",
                codeVerifier: pkce.verifier,
            }),
        ).toMatchObject({ ok: false, code: "invalid_input" })

        // Long realistic tokens up to 4096 chars work in refreshToken, revokeToken and fetchCurrentUser
        const longToken = "t".repeat(1_024)
        const maxToken = "m".repeat(4_096)
        expect((await oauth.refreshToken(longToken)).ok).toBe(true)
        expect((await oauth.refreshToken(maxToken)).ok).toBe(true)
        expect((await oauth.revokeToken({ token: longToken, tokenTypeHint: "access_token" })).ok).toBe(true)
        expect((await oauth.revokeToken({ token: maxToken })).ok).toBe(true)
        expect((await oauth.fetchCurrentUser(longToken)).ok).toBe(true)

        // Over 4096 chars, empty, control characters, surrounding whitespace and unpaired surrogates are rejected
        const badTokens = [
            "",
            "x".repeat(4_097),
            "bad\r_tok",
            "bad\n_tok",
            "bad\0_tok",
            "bad\t_tok",
            " tok",
            "tok ",
            "\ud800",
        ]
        for (const bad of badTokens) {
            expect(await oauth.refreshToken(bad), `refresh ${JSON.stringify(bad)}`).toMatchObject({
                ok: false,
                code: "invalid_input",
            })
            expect(await oauth.revokeToken({ token: bad }), `revoke ${JSON.stringify(bad)}`).toMatchObject({
                ok: false,
                code: "invalid_input",
            })
        }
    })

    test("decodeOAuthTokens accepts case-insensitive bearer and omitted or empty scope while rejecting invalid shapes", async () => {
        for (const payload of [
            {
                access_token: "a1",
                refresh_token: "r1",
                token_type: "bearer",
                expires_in: 600,
                scope: "identify guilds",
            },
            {
                access_token: "a2",
                refresh_token: "r2",
                token_type: "BEARER",
                expires_in: 600,
                scope: "",
            },
            {
                access_token: "a3",
                refresh_token: "r3",
                token_type: "bEaReR",
                expires_in: 600,
            },
        ]) {
            const oauth = createEdgeOAuthClient({
                clientId: "100",
                clientSecret: "sec",
                fetch: async () => Response.json(payload),
            })
            const res = await oauth.refreshToken("ref_tok")
            expect(res.ok).toBe(true)
            if (res.ok) {
                expect(res.data.tokenType).toBe("Bearer")
                expect(res.data.scopes).toEqual(payload.scope ? ["identify", "guilds"] : [])
            }
        }

        for (const badPayload of [
            { access_token: "a", refresh_token: "r", token_type: "Basic", expires_in: 60, scope: "identify" },
            { access_token: "a", refresh_token: "r", token_type: "Bearer", expires_in: 60, scope: null },
            { access_token: "a", refresh_token: "r", token_type: "Bearer", expires_in: 60, scope: 123 },
            { access_token: "a", refresh_token: "r", token_type: "Bearer", expires_in: 60, scope: ["identify"] },
            { access_token: "a", refresh_token: "", token_type: "Bearer", expires_in: 60, scope: "identify" },
            { access_token: "a", token_type: "Bearer", expires_in: 60, scope: "identify" },
        ]) {
            const oauth = createEdgeOAuthClient({
                clientId: "100",
                clientSecret: "sec",
                fetch: async () => Response.json(badPayload),
            })
            expect(await oauth.refreshToken("ref_tok")).toMatchObject({ ok: false, code: "invalid_response" })
        }
    })

    test("clientAuthMethod supports basic and body without duplicating credentials and rejects invalid values", async () => {
        expect(() =>
            createEdgeOAuthClient({ clientId: "100", clientSecret: "sec", clientAuthMethod: "header" as never }),
        ).toThrow(ConfigurationError)

        const seen: Array<{ url: string; auth: string | null; body: URLSearchParams }> = []
        const recordingFetch: EdgeFetch = async (url, init) => {
            seen.push({
                url,
                auth: new Headers(init.headers).get("authorization"),
                body: new URLSearchParams(typeof init.body === "string" ? init.body : ""),
            })
            if (url.endsWith("/revoke")) return new Response(null, { status: 204 })
            return Response.json({
                access_token: "acc",
                refresh_token: "ref",
                token_type: "Bearer",
                expires_in: 3600,
                scope: "identify",
            })
        }

        const bodyClient = createEdgeOAuthClient({
            clientId: "100",
            clientSecret: "top-secret",
            clientAuthMethod: "body",
            fetch: recordingFetch,
        })
        const pkce = bodyClient.createPkce()
        expect(
            (
                await bodyClient.exchangeCode({
                    code: "code_1",
                    redirectUri: "https://dash.example.com/cb",
                    codeVerifier: pkce.verifier,
                })
            ).ok,
        ).toBe(true)
        expect((await bodyClient.refreshToken("ref_1")).ok).toBe(true)
        expect((await bodyClient.revokeToken({ token: "ref_1" })).ok).toBe(true)

        expect(seen).toHaveLength(3)
        for (const call of seen) {
            expect(call.auth).toBeNull()
            expect(call.body.get("client_id")).toBe("100")
            expect(call.body.get("client_secret")).toBe("top-secret")
        }

        // Default basic mode sends Authorization header and never puts client_id or client_secret in body
        seen.length = 0
        const basicClient = createEdgeOAuthClient({
            clientId: "100",
            clientSecret: "top-secret",
            fetch: recordingFetch,
        })
        expect((await basicClient.refreshToken("ref_1")).ok).toBe(true)
        expect((await basicClient.revokeToken({ token: "ref_1" })).ok).toBe(true)
        expect(seen).toHaveLength(2)
        for (const call of seen) {
            expect(call.auth).toBe(`Basic ${Buffer.from("100:top-secret", "utf8").toString("base64")}`)
            expect(call.body.get("client_id")).toBeNull()
            expect(call.body.get("client_secret")).toBeNull()
        }
    })
})

describe("1008.1.0 P1-Edge: strict guild permissions, OAuth identity and current user decoding", () => {
    test("decodeEdgeGuildSummaryList accepts undefined, uint64 strings and safe ints and rejects malformed permissions", async () => {
        const validGuilds = [
            { id: "1", name: "Omitted", icon: null, owner_id: null, features: [] },
            { id: "2", name: "ZeroStr", icon: null, owner_id: null, permissions: "0", features: [] },
            {
                id: "3",
                name: "MaxUint64",
                icon: null,
                owner_id: null,
                permissions: "18446744073709551615",
                features: [],
            },
            { id: "4", name: "SafeInt", icon: null, owner_id: null, permissions: 64, features: [] },
        ]
        const okClient = createEdgeOAuthClient({
            clientId: "100",
            fetch: async () => Response.json(validGuilds),
        })
        const okRes = await okClient.fetchCurrentUserGuilds("acc_123")
        expect(okRes.ok).toBe(true)
        if (okRes.ok) {
            expect(okRes.data.map((guild) => guild.permissions)).toEqual([0n, 0n, (1n << 64n) - 1n, 64n])
        }

        const invalidPermissions: unknown[] = [
            "-1",
            "18446744073709551616",
            "999999999999999999999",
            "01",
            "00",
            "",
            "abc",
            null,
            -1,
            1.5,
            true,
            {},
        ]
        for (const bad of invalidPermissions) {
            const badClient = createEdgeOAuthClient({
                clientId: "100",
                fetch: async () =>
                    Response.json([
                        { id: "1", name: "Bad", icon: null, owner_id: null, permissions: bad, features: [] },
                    ]),
            })
            const res = await badClient.fetchCurrentUserGuilds("acc_123")
            expect(res, `permissions=${JSON.stringify(bad)}`).toMatchObject({ ok: false, code: "invalid_response" })
        }
    })

    test("decodeEdgeOAuthIdentity strictly validates optional email, verified and flags", async () => {
        const baseTokenInfo = (userOverride: Record<string, unknown>) => ({
            application: {
                id: "100",
                name: "Edge App",
                icon: null,
                description: null,
                bot_public: true,
                bot_require_code_grant: false,
            },
            scopes: ["identify", "email"],
            expires: "2026-12-31T00:00:00.000Z",
            user: {
                id: "42",
                username: "neonsy",
                discriminator: "0001",
                global_name: null,
                avatar: null,
                avatar_color: null,
                bot: false,
                system: false,
                ...userOverride,
            },
        })

        const validClient = createEdgeOAuthClient({
            clientId: "100",
            fetch: async () => Response.json(baseTokenInfo({ email: null, verified: false, flags: 64 })),
        })
        const okRes = await validClient.fetchTokenInfo("acc_123")
        expect(okRes.ok).toBe(true)
        if (okRes.ok) {
            expect(okRes.data.user).toMatchObject({ email: null, verified: false, flags: 64 })
        }

        const malformedOverrides: Record<string, unknown>[] = [
            { email: 123 },
            { email: true },
            { verified: "true" },
            { verified: 1 },
            { flags: "64" },
            { flags: null },
            { flags: 1.5 },
            { flags: 2_147_483_648 },
            { flags: -2_147_483_649 },
        ]
        for (const override of malformedOverrides) {
            const badClient = createEdgeOAuthClient({
                clientId: "100",
                fetch: async () => Response.json(baseTokenInfo(override)),
            })
            expect(await badClient.fetchTokenInfo("acc_123"), `override ${JSON.stringify(override)}`).toMatchObject({
                ok: false,
                code: "invalid_response",
            })
        }
    })

    test("decodeEdgeCurrentUser keeps optional fields optional while rejecting malformed present values", async () => {
        const minimalClient = createEdgeOAuthClient({
            clientId: "100",
            fetch: async () =>
                Response.json({
                    id: "42",
                    username: "neonsy",
                    discriminator: "0001",
                    global_name: null,
                    avatar: null,
                    avatar_color: null,
                }),
        })
        const minimal = await minimalClient.fetchCurrentUser("acc_123")
        expect(minimal.ok).toBe(true)
        if (minimal.ok) {
            expect(minimal.data).toEqual({
                id: "42",
                username: "neonsy",
                discriminator: "0001",
                displayName: null,
                avatar: null,
                avatarColor: null,
                isBot: false,
                isSystem: false,
            })
        }

        const validUser = {
            id: "42",
            username: "neonsy",
            discriminator: "0001",
            global_name: "Neonsy",
            avatar: "av_1",
            avatar_color: 0x112233,
            bot: false,
            system: false,
        }
        // Without the email scope, Fluxer sends email null and verified false for everyone
        for (const [sent, shown] of [
            [{ email: null, verified: false }, { email: null }],
            [
                { email: "person@example.com", verified: false },
                { email: "person@example.com", verified: false },
            ],
        ] as const) {
            const client = createEdgeOAuthClient({
                clientId: "100",
                fetch: async () => Response.json({ ...validUser, ...sent }),
            })
            const user = await client.fetchCurrentUser("acc_123")
            if (!user.ok) return expect.fail(user.message)
            const { email, verified } = user.data
            expect({ email, ...(verified === undefined ? {} : { verified }) }).toEqual(shown)
        }
        const badOverrides: Record<string, unknown>[] = [
            { bot: "false" },
            { bot: null },
            { system: 0 },
            { system: null },
            { discriminator: 123 },
            { discriminator: null },
            { global_name: 123 },
            { avatar: false },
            { avatar_color: "blue" },
            { avatar_color: 2_147_483_648 },
            { flags: "0" },
            { flags: null },
            { flags: 1.5 },
            { email: 123 },
            { verified: "true" },
            { banner: 42 },
            { accent_color: "#fff" },
            { accent_color: -2_147_483_649 },
            { bio: [] },
        ]
        for (const override of badOverrides) {
            const badClient = createEdgeOAuthClient({
                clientId: "100",
                fetch: async () => Response.json({ ...validUser, ...override }),
            })
            expect(await badClient.fetchCurrentUser("acc_123"), `override ${JSON.stringify(override)}`).toMatchObject({
                ok: false,
                code: "invalid_response",
            })
        }
    })
})

describe("1008.1.0 P1-Edge: createEdgeRestClient responseType modes", () => {
    test("validates responseType at client creation and per request and supports overrides", async () => {
        expect(() => createEdgeRestClient({ responseType: "xml" as unknown as EdgeRestResponseType })).toThrow(
            ConfigurationError,
        )

        const rest = createEdgeRestClient({
            responseType: "json",
            fetch: async (url) => {
                if (url.endsWith("/no-content")) return new Response(null, { status: 204 })
                if (url.endsWith("/reset")) return new Response(null, { status: 205 })
                if (url.endsWith("/empty-200")) return new Response("", { status: 200 })
                if (url.endsWith("/plain-json")) {
                    return new Response('{"ok":true}', { status: 200, headers: { "content-type": "text/plain" } })
                }
                if (url.endsWith("/html")) {
                    return new Response("<html>err</html>", { status: 200, headers: { "content-type": "text/html" } })
                }
                if (url.endsWith("/bad-utf8")) {
                    return new Response(new Uint8Array([0xff, 0xfe]), {
                        status: 200,
                        headers: { "content-type": "text/plain" },
                    })
                }
                return Response.json({ value: 42 })
            },
        })

        // Invalid per-request responseType returns invalid_input
        expect(
            await rest.request("GET", "/ok", { responseType: "blob" as unknown as EdgeRestResponseType }),
        ).toMatchObject({ ok: false, status: 0, code: "invalid_input" })

        // "json" mode: 204, 205 and HEAD return undefined
        expect(await rest.request("GET", "/no-content")).toMatchObject({ ok: true, status: 204, data: undefined })
        expect(await rest.request("GET", "/reset")).toMatchObject({ ok: true, status: 205, data: undefined })
        expect(await rest.request("HEAD", "/ok")).toMatchObject({ ok: true, status: 200, data: undefined })

        // "json" mode: empty 200 fails with invalid_response
        expect(await rest.request("GET", "/empty-200")).toMatchObject({
            ok: false,
            status: 200,
            code: "invalid_response",
            message: "Expected a JSON response body",
        })

        // "json" mode: parses text/plain JSON and rejects HTML
        expect(await rest.request("GET", "/plain-json")).toMatchObject({
            ok: true,
            status: 200,
            data: { ok: true },
        })
        expect(await rest.request("GET", "/html")).toMatchObject({
            ok: false,
            status: 200,
            code: "invalid_response",
        })

        // Per-request "text" override: returns raw string without JSON.parse, empty 200 -> "", 204/HEAD -> undefined
        expect(await rest.request<string>("GET", "/ok", { responseType: "text" })).toMatchObject({
            ok: true,
            status: 200,
            data: '{"value":42}',
        })
        expect(await rest.request<string>("GET", "/empty-200", { responseType: "text" })).toMatchObject({
            ok: true,
            status: 200,
            data: "",
        })
        expect(await rest.request("GET", "/no-content", { responseType: "text" })).toMatchObject({
            ok: true,
            status: 204,
            data: undefined,
        })
        expect(await rest.request("HEAD", "/ok", { responseType: "text" })).toMatchObject({
            ok: true,
            status: 200,
            data: undefined,
        })
        expect(await rest.request("GET", "/bad-utf8", { responseType: "text" })).toMatchObject({
            ok: false,
            status: 200,
            code: "invalid_response",
        })

        // Per-request "auto" override preserves auto behavior (empty 200 -> undefined, html -> text)
        expect(await rest.request("GET", "/empty-200", { responseType: "auto" })).toMatchObject({
            ok: true,
            status: 200,
            data: undefined,
        })
        expect(await rest.request("GET", "/html", { responseType: "auto" })).toMatchObject({
            ok: true,
            status: 200,
            data: "<html>err</html>",
        })
    })
})

describe("1008.1.0 RT-1 edge HTTP status, HEAD error and Bearer accessToken regressions", () => {
    test("executeEdgeHttp treats 304 Not Modified and 300 Multiple Choices as http_error while normalizing opaqueredirect to status 0", async () => {
        let opaqueCancelled = 0
        const rest = createEdgeRestClient({
            fetch: async (url) => {
                if (url.endsWith("/not-modified")) {
                    return new Response(null, {
                        status: 304,
                        headers: {
                            etag: 'W/"rev-42"',
                            "x-ratelimit-bucket": "conditional-bucket",
                            "x-ratelimit-limit": "50",
                            "x-ratelimit-remaining": "49",
                            "x-ratelimit-reset-after": "1.5",
                        },
                    })
                }
                if (url.endsWith("/multiple-choices")) {
                    return Response.json(
                        { code: "MULTIPLE_CHOICES" },
                        {
                            status: 300,
                            headers: { "x-ratelimit-remaining": "12" },
                        },
                    )
                }
                if (url.endsWith("/opaque-zero")) {
                    return opaqueRedirectResponse(() => {
                        opaqueCancelled += 1
                    })
                }
                if (url.endsWith("/opaque-nonzero")) {
                    return {
                        type: "opaqueredirect",
                        status: 302,
                        ok: false,
                        headers: new Headers({ "x-edge-probe": "2" }),
                        body: new ReadableStream<Uint8Array>({
                            cancel() {
                                opaqueCancelled += 1
                            },
                        }),
                    } as unknown as Response
                }
                return new Response(null, { status: 301, headers: { location: "https://redirect.example/moved" } })
            },
        })

        expect(await rest.request("GET", "/not-modified")).toMatchObject({
            ok: false,
            status: 304,
            code: "http_error",
            headers: { etag: 'W/"rev-42"' },
            rateLimit: {
                bucket: "conditional-bucket",
                limit: 50,
                remaining: 49,
                resetAfterMs: 1_500,
            },
        })

        expect(await rest.request("GET", "/multiple-choices")).toMatchObject({
            ok: false,
            status: 300,
            code: "http_error",
            providerCode: "MULTIPLE_CHOICES",
            rateLimit: { remaining: 12 },
        })

        expect(await rest.request("GET", "/opaque-zero")).toMatchObject({
            ok: false,
            status: 0,
            code: "redirect_blocked",
            headers: { "x-edge-probe": "1" },
        })

        expect(await rest.request("GET", "/opaque-nonzero")).toMatchObject({
            ok: false,
            status: 0,
            code: "redirect_blocked",
            headers: { "x-edge-probe": "2" },
        })

        expect(await rest.request("GET", "/moved")).toMatchObject({
            ok: false,
            status: 301,
            code: "redirect_blocked",
        })

        expect(opaqueCancelled).toBe(2)
    })

    test("executeEdgeHttp returns structured errors for non-2xx HEAD responses while keeping HEAD 200 ok", async () => {
        let cancelledBodies = 0
        const streamBody = () =>
            new ReadableStream<Uint8Array>({
                cancel() {
                    cancelledBodies += 1
                },
            })

        const rest = createEdgeRestClient({
            fetch: async (url) => {
                if (url.endsWith("/ok")) {
                    return new Response(streamBody(), {
                        status: 200,
                        headers: { etag: '"ok-1"', "x-ratelimit-remaining": "10" },
                    })
                }
                if (url.endsWith("/missing")) {
                    return new Response(streamBody(), {
                        status: 404,
                        headers: { "x-request-id": "req-404", "x-ratelimit-remaining": "9" },
                    })
                }
                if (url.endsWith("/unauthorized")) {
                    return new Response(null, { status: 401 })
                }
                if (url.endsWith("/server-error")) {
                    return new Response(streamBody(), {
                        status: 500,
                        headers: { "x-request-id": "req-500" },
                    })
                }
                if (url.endsWith("/not-modified")) {
                    return new Response(null, {
                        status: 304,
                        headers: { etag: 'W/"head-304"', "x-ratelimit-remaining": "8" },
                    })
                }
                if (url.endsWith("/limited")) {
                    return new Response(streamBody(), {
                        status: 429,
                        headers: {
                            "retry-after": "5",
                            "x-ratelimit-bucket": "head-bucket",
                            "x-ratelimit-remaining": "0",
                        },
                    })
                }
                return new Response(null, { status: 200 })
            },
        })

        expect(await rest.request("HEAD", "/ok")).toMatchObject({
            ok: true,
            status: 200,
            data: undefined,
            headers: { etag: '"ok-1"' },
            rateLimit: { remaining: 10 },
        })

        expect(await rest.request("HEAD", "/missing")).toMatchObject({
            ok: false,
            status: 404,
            code: "http_error",
            headers: { "x-request-id": "req-404" },
            rateLimit: { remaining: 9 },
        })

        expect(await rest.request("HEAD", "/unauthorized")).toMatchObject({
            ok: false,
            status: 401,
            code: "http_error",
        })

        expect(await rest.request("HEAD", "/server-error")).toMatchObject({
            ok: false,
            status: 500,
            code: "http_error",
            headers: { "x-request-id": "req-500" },
        })

        expect(await rest.request("HEAD", "/not-modified")).toMatchObject({
            ok: false,
            status: 304,
            code: "http_error",
            headers: { etag: 'W/"head-304"' },
            rateLimit: { remaining: 8 },
        })

        expect(await rest.request("HEAD", "/limited")).toMatchObject({
            ok: false,
            status: 429,
            code: "rate_limit",
            retryAfterMs: 5_000,
            headers: { "retry-after": "5" },
            rateLimit: {
                bucket: "head-bucket",
                remaining: 0,
                retryAfterMs: 5_000,
            },
        })

        expect(cancelledBodies).toBe(4)
    })

    test("validateAccessToken rejects non-ByteString, non-ASCII and whitespace-containing Bearer tokens before fetch", async () => {
        let fetchCalls = 0
        const oauth = createEdgeOAuthClient({
            clientId: "100",
            fetch: async (url, init) => {
                fetchCalls += 1
                // Exercise real Headers ByteString enforcement if a bad token were ever to slip past validation
                new Headers(init.headers)
                if (url.endsWith("/oauth2/@me")) {
                    return Response.json({
                        application: {
                            id: "100",
                            name: "Edge App",
                            icon: null,
                            description: null,
                            bot_public: true,
                            bot_require_code_grant: false,
                        },
                        scopes: ["identify"],
                        expires: "2026-12-31T00:00:00.000Z",
                    })
                }
                if (url.endsWith("/users/@me")) {
                    return Response.json({
                        id: "42",
                        username: "neonsy",
                        discriminator: "0001",
                        global_name: null,
                        avatar: null,
                        avatar_color: null,
                    })
                }
                return Response.json([])
            },
        })

        const invalidAccessTokens = [
            "tok_🚀",
            "tok_日本語",
            "tok_é",
            "tok a",
            " tok",
            "tok ",
            "tok\t1",
            "tok\r\n",
            "",
            "x".repeat(4_097),
        ]
        for (const bad of invalidAccessTokens) {
            expect(await oauth.fetchTokenInfo(bad), `fetchTokenInfo(${JSON.stringify(bad)})`).toMatchObject({
                ok: false,
                status: 0,
                code: "invalid_input",
            })
            expect(await oauth.fetchCurrentUser(bad), `fetchCurrentUser(${JSON.stringify(bad)})`).toMatchObject({
                ok: false,
                status: 0,
                code: "invalid_input",
            })
            expect(
                await oauth.fetchCurrentUserGuilds(bad),
                `fetchCurrentUserGuilds(${JSON.stringify(bad)})`,
            ).toMatchObject({
                ok: false,
                status: 0,
                code: "invalid_input",
            })
        }
        expect(fetchCalls).toBe(0)

        // Valid printable ASCII tokens up to 4096 characters still succeed across all three endpoints
        const validToken = `${"a".repeat(4_080)}._-~+/=!@#`
        expect((await oauth.fetchTokenInfo(validToken)).ok).toBe(true)
        expect((await oauth.fetchCurrentUser(validToken)).ok).toBe(true)
        expect((await oauth.fetchCurrentUserGuilds(validToken)).ok).toBe(true)
        expect(fetchCalls).toBe(3)
    })

    test("rejects non-ByteString and space-bearing REST tokens and custom headers before calling fetch", async () => {
        for (const badToken of ["tok_🚀", "tok_é", "tok a", " tok", "tok\t1", "tok\u0001"]) {
            expect(() => createEdgeRestClient({ token: badToken })).toThrow(ConfigurationError)
        }

        let fetchCalls = 0
        const rest = createEdgeRestClient({
            fetch: async () => {
                fetchCalls++
                return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
            },
        })

        for (const badToken of ["tok_🚀", "tok_é", "tok a", "tok\u007f"]) {
            expect(await rest.request("GET", "/users/@me", { token: badToken })).toMatchObject({
                ok: false,
                status: 0,
                code: "invalid_input",
            })
        }

        for (const badHeader of ["val_🚀", "val\u0100", "val\u0001", "val\u007f", "val\r\n"]) {
            expect(await rest.request("GET", "/users/@me", { headers: { "x-custom": badHeader } })).toMatchObject({
                ok: false,
                status: 0,
                code: "invalid_input",
            })
        }

        expect(fetchCalls).toBe(0)
        // Valid ByteString header value (including Latin-1 and tab) still succeeds
        expect(
            (await rest.request("GET", "/users/@me", { headers: { "x-custom": "ok\tvalue" }, token: "bot.tok_1" })).ok,
        ).toBe(true)
        expect(fetchCalls).toBe(1)
    })
})
