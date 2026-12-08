import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Redacted from "effect/Redacted"
import * as Scope from "effect/Scope"
import { describe, expect, test } from "vitest"
import { oauth as defaultOAuth } from "../../../src/api/default/oauth.js"
import { oauth as nativeOAuth } from "../../../src/api/effect/oauth.js"
import type { Observation } from "../../../src/observer.js"
import { ConfigurationError } from "../../../src/errors.js"
import { modes, type Mode } from "../../support/both-apis.js"

const discoveryUrl = "https://instance.example/.well-known/fluxer"
const apiBase = "https://api.instance.example"
const webappBase = "https://app.instance.example"

function makeMockFetch(
    handler: (url: string, init: RequestInit, headers: Record<string, string>) => Response | Promise<Response>,
) {
    const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = []
    const fetchFn = async (url: string, init: RequestInit = {}): Promise<Response> => {
        const headers: Record<string, string> = {}
        new Headers(init.headers).forEach((value, key) => {
            headers[key] = value
        })
        calls.push({ url, method: init.method ?? "GET", headers })
        if (url === discoveryUrl) {
            return Response.json({
                api_code_version: 1,
                endpoints: {
                    api_public: apiBase,
                    gateway: "wss://gateway.instance.example",
                    media: "https://media.instance.example",
                    static_cdn: "https://cdn.instance.example",
                    webapp: webappBase,
                    invite: "https://invite.instance.example",
                },
                features: { presigned_attachment_uploads: false },
            })
        }
        return handler(url, init, headers)
    }
    return { fetchFn, calls }
}

async function createClient(
    mode: Mode,
    config: {
        clientId: string
        clientSecret: string | Redacted.Redacted<string>
        transport?: { fetch?: (url: string, init: RequestInit) => Promise<Response>; userAgent?: string }
        observe?: (obs: Observation) => void
    },
) {
    if (mode === "default") {
        const client = defaultOAuth.create({
            clientId: config.clientId,
            clientSecret: config.clientSecret as string,
            instance: { url: "https://instance.example" },
            ...(config.transport === undefined ? {} : { transport: config.transport }),
            ...(config.observe === undefined ? {} : { observe: config.observe }),
        })
        return {
            run: async <T>(call: (c: typeof client) => unknown): Promise<T> => {
                const res = (await call(client)) as { isOk(): boolean; value: T; error: unknown }
                if (res.isOk()) return res.value
                throw res.error
            },
            close: () => client.shutdown().then(() => undefined),
        }
    }
    const scope = Scope.makeUnsafe()
    const client = await Effect.runPromise(
        nativeOAuth
            .create({
                clientId: config.clientId,
                clientSecret: config.clientSecret,
                instance: { url: "https://instance.example" },
                ...(config.transport === undefined ? {} : { transport: config.transport }),
                ...(config.observe === undefined ? {} : { observe: config.observe }),
            })
            .pipe(Scope.provide(scope)),
    )
    return {
        run: async <T>(call: (c: typeof client) => unknown): Promise<T> =>
            Effect.runPromise(call(client) as Effect.Effect<T, unknown>),
        close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
    }
}

describe("OAuth2 parity methods, call, prompt, transport, observe and Redacted", () => {
    test.each(modes)(
        "%s supports fetchUser, fetchGuild, fetchGuildRoles, call, prompt, transport and observe",
        async (mode) => {
            const observations: Observation[] = []
            const { fetchFn, calls } = makeMockFetch((url) => {
                if (url === `${apiBase}/v1/users/@me`) {
                    return Response.json({
                        id: "42",
                        username: "alice",
                        discriminator: "0",
                        global_name: "Alice",
                        avatar: null,
                        avatar_color: null,
                        bot: false,
                        system: false,
                        flags: 1,
                        email: "alice@example.test",
                        verified: true,
                        mfa_enabled: true,
                        premium_type: 1,
                    })
                }
                if (url === `${apiBase}/v1/guilds/100`) {
                    return Response.json({
                        id: "100",
                        name: "Guild One",
                        owner_id: "42",
                        features: [],
                        disabled_operations: 4,
                    })
                }
                if (url === `${apiBase}/v1/guilds/100/roles`) {
                    return Response.json([
                        {
                            id: "500",
                            name: "Admin",
                            permissions: "8",
                            position: 1,
                            color: 0,
                            hoist: false,
                            mentionable: false,
                            unicode_emoji: null,
                        },
                    ])
                }
                if (url === `${apiBase}/v1/users/@me/guilds?with_counts=true`) {
                    return Response.json([{ id: "100", name: "Guild One" }])
                }
                return new Response(null, { status: 404 })
            })

            const client = await createClient(mode, {
                clientId: "123",
                clientSecret: mode === "native" ? Redacted.make("secret-xyz") : "secret-xyz",
                transport: { fetch: fetchFn, userAgent: "CustomOAuthApp/1.0" },
                observe: (obs) => observations.push(obs),
            })

            try {
                // prompt parameter in authorizationUrl
                const authUrl = await client.run<string>((c) =>
                    c.authorizationUrl({
                        redirectUri: "https://app.example/callback",
                        scopes: ["identify", "guilds"],
                        state: "state-1",
                        codeChallenge: "a".repeat(43),
                        prompt: "none",
                    }),
                )
                expect(new URL(authUrl).searchParams.get("prompt")).toBe("none")

                await expect(
                    client.run((c) =>
                        c.authorizationUrl({
                            redirectUri: "https://app.example/callback",
                            scopes: ["identify"],
                            state: "state-1",
                            codeChallenge: "a".repeat(43),
                            prompt: "invalid" as "none",
                        }),
                    ),
                ).rejects.toMatchObject({ reason: "input", outcome: "notDispatched" })

                // fetchUser
                const user = await client.run((c) => c.fetchUser("user-token"))
                expect(user).toMatchObject({
                    id: "42",
                    username: "alice",
                    displayName: "Alice",
                    flags: 1,
                    email: "alice@example.test",
                    verified: true,
                    mfaEnabled: true,
                    premiumType: 1,
                })
                expect(Object.isFrozen(user)).toBe(true)

                // fetchGuild
                const guild = await client.run((c) => c.fetchGuild("user-token", "100"))
                expect(guild).toMatchObject({ id: "100", name: "Guild One", disabledOperations: 4 })

                // fetchGuildRoles
                const roles = await client.run((c) => c.fetchGuildRoles("user-token", "100"))
                expect(roles).toHaveLength(1)
                expect(roles).toMatchObject([{ id: "500", guildId: "100", name: "Admin" }])

                // OAuthClient.call with no-param route, parameterized route, and query+headers route
                const me = await client.run<{ status: number; body: { id: string } }>((c) =>
                    c.call("user-token", "GET /users/@me"),
                )
                expect(me.status).toBe(200)
                expect(me.body.id).toBe("42")

                const guildCall = await client.run<{ status: number; body: { name: string } }>((c) =>
                    c.call("user-token", "GET /guilds/{guild_id}", { params: { guild_id: "100" } }),
                )
                expect(guildCall.body.name).toBe("Guild One")

                const guildsCall = await client.run<{ status: number; body: readonly { id: string }[] }>((c) =>
                    c.call("user-token", "GET /users/@me/guilds", {
                        query: { with_counts: true },
                        headers: { "X-Custom": "yes" },
                    }),
                )
                expect(guildsCall.body).toEqual([{ id: "100", name: "Guild One" }])

                // Custom transport User-Agent applied to discovery AND all OAuth HTTP requests
                expect(calls.length).toBeGreaterThanOrEqual(7)
                for (const entry of calls) expect(entry.headers["user-agent"]).toBe("CustomOAuthApp/1.0")

                // Observer received templated REST observations without raw IDs or credentials
                const routes = observations.map((obs) => (obs.type === "rest" ? obs.route : ""))
                expect(routes).toEqual([
                    "/users/@me",
                    "/guilds/:id",
                    "/guilds/:id/roles",
                    "/users/@me",
                    "/guilds/:id",
                    "/users/@me/guilds",
                ])
            } finally {
                await client.close()
            }
        },
    )

    test("validates HTTP-only transport, observe and Effect Redacted clientSecret", async () => {
        // Default API rejects webSocket transport, non-function observe, and Redacted clientSecret
        expect(() =>
            defaultOAuth.create({
                clientId: "123",
                clientSecret: "secret",
                transport: { webSocket: () => ({}) } as unknown as { fetch?: typeof fetch },
            }),
        ).toThrow(ConfigurationError)

        expect(() =>
            defaultOAuth.create({
                clientId: "123",
                clientSecret: "secret",
                observe: "not-a-fn" as unknown as (obs: Observation) => void,
            }),
        ).toThrow(ConfigurationError)

        expect(() =>
            defaultOAuth.create({
                clientId: "123",
                clientSecret: Redacted.make("secret") as unknown as string,
            }),
        ).toThrow(ConfigurationError)

        // Effect API rejects empty Redacted clientSecret without quoting raw value
        const scope = Scope.makeUnsafe()
        const emptySecretExit = await Effect.runPromiseExit(
            nativeOAuth.create({ clientId: "123", clientSecret: Redacted.make("") }).pipe(Scope.provide(scope)),
        )
        expect(Exit.isFailure(emptySecretExit)).toBe(true)
        await Effect.runPromise(Scope.close(scope, Exit.void))
    })

    test.each(modes)(
        "%s sets details.read on OAuthClient.call local validation errors for GET routes",
        async (mode) => {
            const { fetchFn, calls } = makeMockFetch(() => new Response(null, { status: 404 }))
            const client = await createClient(mode, {
                clientId: "123",
                clientSecret: mode === "native" ? Redacted.make("secret-xyz") : "secret-xyz",
                transport: { fetch: fetchFn },
            })
            try {
                await expect(
                    client.run((c) => c.call("user-token", "GET /guilds/{guild_id}", {} as never)),
                ).rejects.toMatchObject({
                    _tag: "OAuthOperationError",
                    operation: "oauth.request",
                    reason: "input",
                    outcome: "notDispatched",
                    details: expect.objectContaining({ read: true }),
                })

                await expect(
                    client.run((c) => c.call("user-token", "GET /users/@me", { extra: true } as never)),
                ).rejects.toMatchObject({
                    _tag: "OAuthOperationError",
                    operation: "oauth.request",
                    reason: "input",
                    outcome: "notDispatched",
                    details: expect.objectContaining({ read: true }),
                })

                await expect(
                    client.run((c) => c.call("user-token", "POST /users/@me" as never, { extra: true } as never)),
                ).rejects.toMatchObject({
                    _tag: "OAuthOperationError",
                    operation: "oauth.request",
                    reason: "input",
                    outcome: "notDispatched",
                    details: expect.objectContaining({ read: false }),
                })

                await expect(
                    client.run((c) => c.call("user-token", "TRACE /users/@me" as never)),
                ).rejects.toMatchObject({
                    _tag: "OAuthOperationError",
                    operation: "oauth.request",
                    reason: "input",
                    outcome: "notDispatched",
                    details: expect.objectContaining({ read: false }),
                })

                expect(calls).toHaveLength(0)
            } finally {
                await client.close()
            }
        },
    )
})
