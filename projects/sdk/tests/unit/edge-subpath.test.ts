import { existsSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"
import { parseAst } from "vitest/node"
import * as edge from "../../src/edge.js"
import {
    AllowedMentions,
    ConfigurationError,
    EmbedBuilder,
    MessageBuilder,
    MessageFlags,
    OAuthScopes,
    Permissions,
    createEdgeOAuthClient,
    createEdgeRestClient,
    createEdgeWebhookClient,
    discoverEdgeInstance,
    parseFluxerMarkdown,
    renderCard,
    type EdgeFetch,
} from "../../src/edge.js"
import { hostedDiscoveryDocument } from "../../src/internal/testing/discovery.js"
import { defaultUserAgent } from "../../src/internal/transport/user-agent.js"

const sdkRoot = fileURLToPath(new URL("../../", import.meta.url))
const distRoot = resolve(sdkRoot, "dist")

function collectModuleSpecifiers(source: string): string[] {
    const ast = parseAst(source, { lang: "js" })
    const specs: string[] = []
    const walk = (node: unknown) => {
        if (!node || typeof node !== "object") return
        if (Array.isArray(node)) {
            for (const item of node) walk(item)
            return
        }
        const record = node as Record<string, unknown>
        const type = record.type
        if (
            (type === "ImportDeclaration" || type === "ExportNamedDeclaration" || type === "ExportAllDeclaration") &&
            record.source &&
            typeof (record.source as { value?: unknown }).value === "string"
        ) {
            specs.push((record.source as { value: string }).value)
        } else if (
            type === "ImportExpression" &&
            record.source &&
            (record.source as { type?: unknown }).type === "Literal" &&
            typeof (record.source as { value?: unknown }).value === "string"
        ) {
            specs.push((record.source as { value: string }).value)
        }
        for (const value of Object.values(record)) walk(value)
    }
    walk(ast)
    return specs
}

function collectTransitiveExternalImports(entryAbsPath: string): Map<string, string[]> {
    const visited = new Set<string>()
    const externals = new Map<string, string[]>()

    const visit = (filePath: string) => {
        if (visited.has(filePath)) return
        visited.add(filePath)
        const source = readFileSync(filePath, "utf8")
        for (const spec of collectModuleSpecifiers(source)) {
            if (spec.startsWith(".")) {
                const target = resolve(dirname(filePath), spec)
                if (existsSync(target)) visit(target)
                continue
            }
            if (spec.startsWith("#sdk/")) {
                const sub = spec.slice(5)
                const target = resolve(distRoot, sub.endsWith(".js") ? sub : `${sub}.js`)
                if (existsSync(target)) visit(target)
                continue
            }
            const list = externals.get(spec) ?? []
            list.push(filePath.slice(distRoot.length + 1).replaceAll("\\", "/"))
            externals.set(spec, list)
        }
    }

    visit(entryAbsPath)
    return externals
}

describe("edge subpath surface and core re-exports", () => {
    test("re-exports core helpers and exports runtime functions", () => {
        expect(Object.values(edge).some((value) => typeof value === "function")).toBe(true)
        expect(parseFluxerMarkdown("**edge**")).toEqual([{ type: "bold", children: [{ type: "text", value: "edge" }] }])
        expect(renderCard({ title: "Edge Card" }).messages).toHaveLength(1)
    })
})

describe("discoverEdgeInstance", () => {
    test("discovers /.well-known/fluxer with manual redirects, allowlisted redirects and bound helpers", async () => {
        const calls: Array<{ url: string; redirect: RequestRedirect | undefined; userAgent: string | null }> = []
        const mockFetch: EdgeFetch = async (url, init) => {
            calls.push({
                url,
                redirect: init.redirect,
                userAgent: new Headers(init.headers).get("user-agent"),
            })
            if (url === "https://old.example/.well-known/fluxer") {
                return new Response(null, {
                    status: 308,
                    headers: { location: "https://new.example/.well-known/fluxer" },
                })
            }
            return Response.json({
                ...hostedDiscoveryDocument,
                registration: {
                    mode: "approval",
                    admin_registration_urls_enabled: false,
                    pending_approval_message: "Check back after moderator review",
                },
            })
        }

        const result = await discoverEdgeInstance("https://old.example", {
            fetch: mockFetch,
            allowedRedirectOrigins: ["https://new.example"],
        })
        expect(result.ok).toBe(true)
        if (result.ok) {
            expect(result.status).toBe(200)
            expect(result.data.endpoints.apiPublic).toBe("https://fluxer.com/api")
            expect(result.data.endpoints.webapp).toBe("https://fluxer.com")
            expect(result.data.registration?.pendingApprovalMessage).toBe("Check back after moderator review")
            expect(result.data.links.channel({ id: "2", guildId: "1" })).toBe("https://fluxer.com/channels/1/2")
            expect(result.data.assets.defaultAvatar("12")).toBe("https://fluxerstatic.com/avatars/0.png")
        }
        expect(calls).toHaveLength(2)
        expect(calls[0]!.redirect).toBe("manual")
        expect(calls[0]!.userAgent).toBe(defaultUserAgent())
        expect(calls[1]!.url).toBe("https://new.example/.well-known/fluxer")
    })

    test("blocks disallowed redirect origins, path changes, HTTP downgrades and redirect loops", async () => {
        const blockedOrigin = await discoverEdgeInstance("https://origin.example", {
            allowedRedirectOrigins: ["https://allowed.example"],
            fetch: async () =>
                new Response(null, {
                    status: 302,
                    headers: { location: "https://evil.example/.well-known/fluxer" },
                }),
        })
        expect(blockedOrigin).toMatchObject({ ok: false, status: 302, code: "redirect_blocked" })

        const blockedPath = await discoverEdgeInstance("https://origin.example", {
            fetch: async () =>
                new Response(null, { status: 302, headers: { location: "https://origin.example/other" } }),
        })
        expect(blockedPath).toMatchObject({ ok: false, status: 302, code: "redirect_blocked" })

        const blockedDowngrade = await discoverEdgeInstance("https://origin.example", {
            fetch: async () =>
                new Response(null, { status: 302, headers: { location: "http://origin.example/.well-known/fluxer" } }),
        })
        expect(blockedDowngrade).toMatchObject({ ok: false, status: 302, code: "redirect_blocked" })

        const loopBlocked = await discoverEdgeInstance("https://origin.example", {
            maxRedirects: 1,
            fetch: async () =>
                new Response(null, { status: 302, headers: { location: "https://origin.example/.well-known/fluxer" } }),
        })
        expect(loopBlocked).toMatchObject({ ok: false, status: 302, code: "redirect_blocked" })
    })

    test("handles 429 retryAfterMs, timeout and isolated per-request calls", async () => {
        const limited = await discoverEdgeInstance("https://fluxer.com", {
            fetch: async () => Response.json({ retry_after: 2.5 }, { status: 429, headers: { "retry-after": "2" } }),
        })
        expect(limited).toMatchObject({ ok: false, status: 429, code: "rate_limit", retryAfterMs: 2_500 })

        const timedOut = await discoverEdgeInstance("https://fluxer.com", {
            timeoutMs: 25,
            fetch: (_url, init) =>
                new Promise<Response>((_resolve, reject) => {
                    init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
                }),
        })
        expect(timedOut).toMatchObject({ ok: false, status: 0, code: "timeout" })

        // Separate calls do not share cached I/O promises across Workers requests
        let counter = 0
        const countingFetch: EdgeFetch = async () => {
            counter += 1
            return Response.json(hostedDiscoveryDocument)
        }
        const first = await discoverEdgeInstance("https://fluxer.com", { fetch: countingFetch })
        const second = await discoverEdgeInstance("https://fluxer.com", { fetch: countingFetch })
        expect(first.ok && second.ok).toBe(true)
        expect(counter).toBe(2)
    })
})

describe("createEdgeOAuthClient", () => {
    test("builds consent URLs and executes exchangeCode, refreshToken, revokeToken, fetchTokenInfo, fetchCurrentUser and fetchCurrentUserGuilds", async () => {
        const requests: Array<{ url: string; method: string; auth: string | null; body: string | null }> = []
        const mockFetch: EdgeFetch = async (url, init) => {
            const headers = new Headers(init.headers)
            requests.push({
                url,
                method: init.method ?? "GET",
                auth: headers.get("authorization"),
                body: typeof init.body === "string" ? init.body : null,
            })
            if (url.endsWith("/oauth2/token")) {
                return Response.json({
                    access_token: "acc_123",
                    refresh_token: "ref_456",
                    token_type: "Bearer",
                    expires_in: 3600,
                    scope: "identify guilds",
                })
            }
            if (url.endsWith("/oauth2/token/revoke")) {
                return new Response(null, { status: 204 })
            }
            if (url.endsWith("/oauth2/@me")) {
                return Response.json({
                    application: {
                        id: "100",
                        name: "Edge App",
                        icon: null,
                        description: "Dashboard",
                        bot_public: true,
                        bot_require_code_grant: false,
                    },
                    scopes: ["identify", "guilds"],
                    expires: "2026-12-31T00:00:00.000Z",
                    user: {
                        id: "42",
                        username: "neonsy",
                        discriminator: "0001",
                        global_name: "Neonsy",
                        avatar: null,
                        avatar_color: null,
                        bot: false,
                        system: false,
                    },
                })
            }
            if (url.endsWith("/users/@me")) {
                return Response.json({
                    id: "42",
                    username: "neonsy",
                    discriminator: "0001",
                    global_name: "Neonsy",
                    avatar: "abc123",
                    avatar_color: 0x3366ff,
                    bot: false,
                    system: false,
                    email: "neonsy@example.com",
                    verified: true,
                })
            }
            if (url.includes("/users/@me/guilds")) {
                return Response.json([
                    {
                        id: "900",
                        name: "Fluxer HQ",
                        icon: "icon_hash",
                        owner_id: "42",
                        owner: true,
                        permissions: Permissions.Administrator.toString(),
                        features: ["ANIMATED_ICON"],
                    },
                ])
            }
            return new Response(null, { status: 404 })
        }

        const client = createEdgeOAuthClient({
            clientId: "100",
            clientSecret: "secrét-key",
            fetch: mockFetch,
            userAgent: "EdgeApp/1.0",
        })

        const pkce = client.createPkce()
        const state = client.createState()
        const authUrl = client.authorizeUrl({
            redirectUri: "https://dash.example.com/callback",
            scopes: [OAuthScopes.Identify, OAuthScopes.Guilds, OAuthScopes.Bot],
            state,
            codeChallenge: pkce.challenge,
            guildId: "900",
            permissions: Permissions.ViewChannel,
            disableGuildSelect: true,
            prompt: "consent",
        })
        const parsedAuth = new URL(authUrl)
        expect(parsedAuth.origin + parsedAuth.pathname).toBe("https://fluxer.com/oauth2/authorize")
        expect(parsedAuth.searchParams.get("code_challenge")).toBe(pkce.challenge)
        expect(parsedAuth.searchParams.get("code_challenge_method")).toBe("S256")
        expect(parsedAuth.searchParams.get("guild_id")).toBe("900")
        expect(parsedAuth.searchParams.get("permissions")).toBe(Permissions.ViewChannel.toString())

        const exchanged = await client.exchangeCode({
            code: "code_xyz",
            redirectUri: "https://dash.example.com/callback",
            codeVerifier: pkce.verifier,
        })
        expect(exchanged.ok).toBe(true)
        if (exchanged.ok) {
            expect(exchanged.data.accessToken).toBe("acc_123")
            expect(exchanged.data.scopes).toEqual(["identify", "guilds"])
        }

        const refreshed = await client.refreshToken("ref_456")
        expect(refreshed.ok).toBe(true)

        const revoked = await client.revokeToken({ token: "ref_456" })
        expect(revoked).toMatchObject({ ok: true, status: 204, data: undefined })

        const tokenInfo = await client.fetchTokenInfo("acc_123")
        expect(tokenInfo.ok).toBe(true)
        if (tokenInfo.ok) {
            expect(tokenInfo.data.application.name).toBe("Edge App")
            expect(tokenInfo.data.user?.username).toBe("neonsy")
        }

        const currentUser = await client.fetchCurrentUser("acc_123")
        expect(currentUser.ok).toBe(true)
        if (currentUser.ok) {
            expect(currentUser.data.id).toBe("42")
            expect(currentUser.data.email).toBe("neonsy@example.com")
        }

        const guilds = await client.fetchCurrentUserGuilds("acc_123", { after: "500", limit: 50 })
        expect(guilds.ok).toBe(true)
        if (guilds.ok) {
            expect(guilds.data).toHaveLength(1)
            expect(guilds.data[0]!.ownerId).toBe("42")
            expect(guilds.data[0]!.permissions).toBe(Permissions.Administrator)
        }

        expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
            "POST https://fluxer.com/api/v1/oauth2/token",
            "POST https://fluxer.com/api/v1/oauth2/token",
            "POST https://fluxer.com/api/v1/oauth2/token/revoke",
            "GET https://fluxer.com/api/v1/oauth2/@me",
            "GET https://fluxer.com/api/v1/users/@me",
            "GET https://fluxer.com/api/v1/users/@me/guilds?after=500&limit=50",
        ])
        // Basic auth header uses UTF-8 base64 encoding matching Buffer.from("100:secrét-key").toString("base64")
        expect(requests[0]!.auth).toBe(`Basic ${Buffer.from("100:secrét-key", "utf8").toString("base64")}`)
        expect(requests[3]!.auth).toBe("Bearer acc_123")
    })

    // Fluxer refuses a token request without the secret with a bare invalid_client
    // (fluxer_api/src/api/oauth/OAuth2Service.ts:273-279 at dceea4e2)
    // Fails on the old code: The three requests were sent and failed on the server
    test("token requests without a client secret fail before any request, while other methods still work", async () => {
        const calls: string[] = []
        const client = createEdgeOAuthClient({
            clientId: "100",
            fetch: async (url) => {
                calls.push(String(url))
                return Response.json([])
            },
        })
        const exchange = { code: "c", redirectUri: "https://example.com/cb", codeVerifier: "a".repeat(43) }
        for (const result of [
            await client.exchangeCode(exchange),
            await client.refreshToken("refresh"),
            await client.revokeToken({ token: "refresh" }),
        ]) {
            expect(result).toMatchObject({ ok: false, code: "invalid_input", status: 0 })
            expect(result.ok ? "" : result.message).toContain("clientSecret")
        }
        expect(calls).toEqual([])
        const { challenge } = client.createPkce()
        const url = client.authorizeUrl({
            redirectUri: "https://example.com/cb",
            scopes: ["identify"],
            state: client.createState(),
            codeChallenge: challenge,
        })
        expect(new URL(url).searchParams.get("client_id")).toBe("100")
        expect(await client.fetchCurrentUserGuilds("access")).toMatchObject({ ok: true, data: [] })
        expect(calls).toHaveLength(1)
    })

    test("fetchCurrentUserGuilds decodes Fluxer owner_id without boolean owner and rejects malformed owner_id", async () => {
        const validClient = createEdgeOAuthClient({
            clientId: "100",
            fetch: async () =>
                Response.json([
                    {
                        id: "901",
                        name: "Owner ID Guild",
                        icon: null,
                        owner_id: "777",
                        permissions: "40",
                        features: [],
                    },
                ]),
        })
        const okResult = await validClient.fetchCurrentUserGuilds("acc_123")
        expect(okResult.ok).toBe(true)
        if (okResult.ok) {
            expect(okResult.data[0]!.ownerId).toBe("777")
            expect(okResult.data[0]!.owner).toBe(false)
            expect(okResult.data[0]!.permissions).toBe(40n)
        }

        const invalidClient = createEdgeOAuthClient({
            clientId: "100",
            fetch: async () =>
                Response.json([
                    {
                        id: "902",
                        name: "Bad Owner Guild",
                        icon: null,
                        owner_id: "not-a-snowflake",
                        permissions: "0",
                        features: [],
                    },
                ]),
        })
        const badResult = await invalidClient.fetchCurrentUserGuilds("acc_123")
        expect(badResult.ok).toBe(false)
        if (!badResult.ok) expect(badResult.code).toBe("invalid_response")
    })
})

describe("createEdgeWebhookClient and fromUrl", () => {
    test("rejects attachments and references instead of posting only the builder's text", async () => {
        let requests = 0
        const webhook = createEdgeWebhookClient({
            id: "100",
            token: "tok_abc",
            fetch: async () => {
                requests++
                return new Response(null, { status: 204 })
            },
        })
        const file = { filename: "report.txt", data: new Uint8Array([33]) }
        for (const message of [
            new MessageBuilder().content("Report").attachment(file),
            new MessageBuilder().attachment(file),
            new MessageBuilder().content("Reply").reference({ id: "42", channelId: "12" }),
        ]) {
            expect(await webhook.send(message, { wait: false })).toMatchObject({ ok: false, code: "invalid_input" })
        }
        expect(requests).toBe(0)
    })

    test("checks webhook thread targets and sends only the validated post settings and mention IDs", async () => {
        const calls: Array<{ thread: string | null; body: unknown }> = []
        const webhook = createEdgeWebhookClient({
            id: "100",
            token: "tok_abc",
            fetch: async (url, init) => {
                calls.push({ thread: new URL(url).searchParams.get("thread_id"), body: JSON.parse(String(init.body)) })
                return new Response(null, { status: 204 })
            },
        })
        const invalid = { ok: false, code: "invalid_input" }
        const target = { threadId: "100", wait: false }
        const post = { content: "Report", threadName: "Results" }
        expect(await webhook.send(post, target)).toMatchObject(invalid)
        expect(await webhook.send({ content: "Report", threadId: "101" }, target)).toMatchObject(invalid)
        for (const input of [
            { ...post, threadId: "100" },
            { ...post, threadName: " \u202e " },
            { ...post, threadName: "a".repeat(101) },
            { ...post, appliedTagIds: ["01"] },
            { ...post, appliedTagIds: ["1", "2", "3", "4", "5", "6"] },
            { content: "Report", appliedTagIds: ["1"] },
        ]) {
            expect(await webhook.send(input, { wait: false }), JSON.stringify(input)).toMatchObject(invalid)
        }
        expect(calls).toHaveLength(0)

        const users = Array.from({ length: 100 }, (_, index) => String(index + 1))
        const allowedMentions = { users, roles: [" 9223372036854775807 "] }
        const threadName = ` ${"a".repeat(100)} `
        const newPost = { ...post, threadName, appliedTagIds: [" 1 ", "2", "3", "4", "5"], allowedMentions }
        expect(await webhook.send(newPost, { wait: false })).toMatchObject({ ok: true })
        expect(await webhook.send({ content: "Update", threadId: " 100 " }, target)).toMatchObject({ ok: true })
        expect(calls).toMatchObject([
            {
                thread: null,
                body: {
                    thread_name: threadName,
                    applied_tags: ["1", "2", "3", "4", "5"],
                    allowed_mentions: { users, roles: ["9223372036854775807"] },
                },
            },
            { thread: "100", body: { content: "Update" } },
        ])
    })

    test("checks webhook embed colors and treats empty strings as absent only for edits", async () => {
        const bodies: unknown[] = []
        const webhook = createEdgeWebhookClient({
            id: "100",
            token: "tok_abc",
            fetch: async (_url, init) => {
                bodies.push(JSON.parse(String(init.body)))
                return Response.json({ id: "700", channel_id: "300", content: "", embeds: [] })
            },
        })
        const invalid = { ok: false, code: "invalid_input" }
        const emptyColor = { embeds: [{ title: "Kept", color: "" }] }
        expect(await webhook.send(emptyColor)).toMatchObject(invalid)
        expect(await webhook.editMessage("700", { embeds: [{ color: "" }] })).toMatchObject(invalid)
        expect(await webhook.editMessage("700", { embeds: [{ color: "123abc" }] })).toMatchObject(invalid)
        expect(await webhook.send({ embeds: [{ color: " +002003199 " }] })).toMatchObject({ ok: true })
        expect(await webhook.editMessage("700", { embeds: [{ color: "0" }] })).toMatchObject({ ok: true })
        expect(await webhook.editMessage("700", emptyColor)).toMatchObject({ ok: true })
        expect(bodies).toMatchObject([{ embeds: [{ color: 2003199 }] }, { embeds: [{ color: 0 }] }, emptyColor])
    })

    test("supports send, fetchMessage, editMessage, deleteMessage and self-hosted fromUrl", async () => {
        const calls: Array<{ url: string; method: string; body: unknown }> = []
        const mockFetch: EdgeFetch = async (url, init) => {
            const parsedBody = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined
            calls.push({ url, method: init.method ?? "GET", body: parsedBody })
            if (init.method === "DELETE" || url.includes("wait=false")) {
                return new Response(null, { status: 204 })
            }
            return Response.json({
                id: "700",
                channel_id: "300",
                webhook_id: "12345",
                content: "Delivered",
                embeds: [],
                timestamp: "2026-06-01T00:00:00.000Z",
            })
        }

        const webhook = createEdgeWebhookClient.fromUrl("https://chat.example.org/api/webhooks/12345/tok_abc", {
            fetch: mockFetch,
        })
        expect(webhook.id).toBe("12345")

        const invalid = { ok: false, code: "invalid_input", status: 0 }
        const edit = { content: "Updated", attachments: [] }
        expect(await webhook.editMessage("700", edit)).toMatchObject(invalid)
        const writable = MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications
        for (const flags of [MessageFlags.EmbedsFromLinks, MessageFlags.VoiceMessage, -1, 0.5, 2 ** 32 + writable]) {
            const input = { content: "Report", flags }
            expect(await webhook.send(input)).toMatchObject(invalid)
            expect(await webhook.editMessage("700", input)).toMatchObject(invalid)
        }
        for (const allowedMentions of [
            { everyone: true, users: ["30"] },
            { everyone: true, roles: ["40"] },
            { users: ["bad"] },
            { roles: ["9223372036854775808"] },
            { users: Array.from({ length: 101 }, (_, index) => String(index + 1)) },
            { roles: Array.from({ length: 101 }, (_, index) => String(index + 1)) },
        ]) {
            const payload = { content: "Mixed", allowedMentions }
            expect(await webhook.send(payload)).toMatchObject(invalid)
            expect(await webhook.editMessage("700", payload)).toMatchObject(invalid)
            expect(await webhook.editMessage("700", { flags: 0, allowedMentions })).toMatchObject(invalid)
        }
        expect(calls).toHaveLength(0)

        const sent = await webhook.send(
            new MessageBuilder()
                .content("Hello")
                .embed(new EmbedBuilder().title("Status").footer("Footer"))
                .flags(writable),
            { threadId: "888" },
        )
        expect(sent.ok).toBe(true)
        if (sent.ok) expect(sent.data?.id).toBe("700")

        const fireForget = await webhook.send("Ping", { wait: false })
        expect(fireForget).toMatchObject({ ok: true, status: 204, data: undefined })

        const fetched = await webhook.fetchMessage("700", { threadId: "888" })
        expect(fetched.ok).toBe(true)

        const edited = await webhook.editMessage("700", { content: "Updated", flags: 0 }, { threadId: "888" })
        expect(edited.ok).toBe(true)

        const deleted = await webhook.deleteMessage("700", { threadId: "888" })
        expect(deleted).toMatchObject({ ok: true, status: 204, data: undefined })

        expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
            "POST https://chat.example.org/api/v1/webhooks/12345/tok_abc?wait=true&thread_id=888",
            "POST https://chat.example.org/api/v1/webhooks/12345/tok_abc?wait=false",
            "GET https://chat.example.org/api/v1/webhooks/12345/tok_abc/messages/700?thread_id=888",
            "PATCH https://chat.example.org/api/v1/webhooks/12345/tok_abc/messages/700?thread_id=888",
            "DELETE https://chat.example.org/api/v1/webhooks/12345/tok_abc/messages/700?thread_id=888",
        ])
        expect(calls[0]!.body).toMatchObject({
            flags: writable,
            content: "Hello",
            allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
            embeds: [{ title: "Status", footer: { text: "Footer" } }],
        })
        expect(calls[3]!.body).toEqual({ content: "Updated", flags: 0 })
        expect(() => createEdgeWebhookClient.fromUrl("http://insecure.example/api/webhooks/1/tok")).toThrow(
            ConfigurationError,
        )
    })
})

describe("createEdgeRestClient", () => {
    test("rejects version prefixes and webhook credentials before dispatch, including encoded route names", async () => {
        const calls: string[] = []
        const rest = createEdgeRestClient({
            token: "bot_token",
            fetch: async (url) => {
                calls.push(url)
                return Response.json({})
            },
        })
        for (const path of [
            "/v1",
            "/v1/users/@me",
            "/%76%31/users/@me",
            "/webhooks/123/hook_token?wait=false",
            "/%77ebhooks/123/hook_token/messages/456",
        ]) {
            const result = await rest.request("GET", path)
            expect(result, path).toMatchObject({ ok: false, status: 0, code: "invalid_input" })
            expect(JSON.stringify(result)).not.toContain("hook_token")
        }
        expect(calls).toHaveLength(0)
        const valid = ["/webhooks/123", "/channels/123/webhooks", "/V1/ping", "/users/@me?next=/v1"]
        for (const path of valid) expect(await rest.request("GET", path), path).toMatchObject({ ok: true })
        expect(calls).toEqual(valid.map((path) => rest.apiBaseUrl + path))
    })

    test("sends Bot/Bearer auth, User-Agent, parses rate-limit headers and handles 429, abort and validation", async () => {
        const seen: Array<{ url: string; headers: Headers; redirect: RequestRedirect | undefined }> = []
        const mockFetch: EdgeFetch = async (url, init) => {
            seen.push({ url, headers: new Headers(init.headers), redirect: init.redirect })
            if (url.includes("/rate-limited")) {
                return Response.json(
                    { code: "RATE_LIMITED", retry_after: 1.5, global: true },
                    {
                        status: 429,
                        headers: {
                            "retry-after": "1",
                            "x-ratelimit-bucket": "bucket-a",
                            "x-ratelimit-limit": "5",
                            "x-ratelimit-remaining": "0",
                            "x-ratelimit-reset-after": "1.5",
                            "x-ratelimit-global": "true",
                        },
                    },
                )
            }
            return Response.json(
                { id: "123", name: "general" },
                {
                    status: 200,
                    headers: {
                        "x-ratelimit-bucket": "chan-get",
                        "x-ratelimit-limit": "10",
                        "x-ratelimit-remaining": "9",
                        "x-ratelimit-reset-after": "0.5",
                    },
                },
            )
        }

        const rest = createEdgeRestClient({
            token: "bot_secret_token",
            authScheme: "Bot",
            fetch: mockFetch,
            userAgent: "MyWorker/2.0",
        })

        const ok = await rest.request<{ id: string; name: string }>("GET", "/channels/123", {
            query: { with_counts: true, tag: ["a", "b"] },
        })
        expect(ok.ok).toBe(true)
        if (ok.ok) {
            expect(ok.status).toBe(200)
            expect(ok.data).toEqual({ id: "123", name: "general" })
            expect(ok.rateLimit).toEqual({
                bucket: "chan-get",
                limit: 10,
                remaining: 9,
                resetAfterMs: 500,
            })
        }
        expect(seen[0]!.url).toBe("https://fluxer.com/api/v1/channels/123?with_counts=true&tag=a&tag=b")
        expect(seen[0]!.headers.get("authorization")).toBe("Bot bot_secret_token")
        expect(seen[0]!.headers.get("user-agent")).toBe("MyWorker/2.0")
        expect(seen[0]!.redirect).toBe("manual")

        const limited = await rest.request("POST", "/rate-limited", {
            body: { content: "hi" },
            authScheme: "Bearer",
            token: "user_tok",
        })
        expect(limited).toMatchObject({
            ok: false,
            status: 429,
            code: "rate_limit",
            retryAfterMs: 1_500,
            providerCode: "RATE_LIMITED",
            rateLimit: { bucket: "bucket-a", global: true, remaining: 0, limit: 5, retryAfterMs: 1_500 },
        })
        expect(seen[1]!.headers.get("authorization")).toBe("Bearer user_tok")

        // Path traversal, encoded traversal, GET body and reserved headers fail locally with invalid_input
        expect(await rest.request("GET", "/channels/../secret")).toMatchObject({ ok: false, code: "invalid_input" })
        expect(await rest.request("GET", "/channels/.%2e/secret")).toMatchObject({ ok: false, code: "invalid_input" })
        expect(await rest.request("GET", "/channels/%2e./secret")).toMatchObject({ ok: false, code: "invalid_input" })
        expect(await rest.request("GET", "//evil.example/v1")).toMatchObject({ ok: false, code: "invalid_input" })
        expect(await rest.request("GET", "/users/@me", { body: { x: 1 } })).toMatchObject({
            ok: false,
            code: "invalid_input",
        })
        expect(await rest.request("GET", "/users/@me", { headers: { Host: "evil.example" } })).toMatchObject({
            ok: false,
            code: "invalid_input",
        })
        expect(await rest.request("GET", "/users/@me", { headers: { Authorization: "Bot evil" } })).toMatchObject({
            ok: false,
            code: "invalid_input",
        })
        expect(await rest.request("GET", "/users/@me", { headers: { Cookie: "a=b" } })).toMatchObject({
            ok: false,
            code: "invalid_input",
        })
        expect(() => createEdgeRestClient({ apiBaseUrl: "http://localhost:8080/api/v1" })).toThrow(ConfigurationError)
        expect(
            createEdgeRestClient({ apiBaseUrl: "http://localhost:8080/api/v1", allowInsecure: true }).apiBaseUrl,
        ).toBe("http://localhost:8080/api/v1")

        // Caller AbortSignal yields code: "aborted"
        const controller = new AbortController()
        controller.abort()
        const aborted = await rest.request("GET", "/users/@me", { signal: controller.signal })
        expect(aborted).toMatchObject({ ok: false, status: 0, code: "aborted" })
        expect(AllowedMentions.none.everyone).toBe(false)
    })

    test("blocks 301, 302, 307, 308 and opaqueredirect responses with redirect_blocked and cancels bodies", async () => {
        for (const status of [301, 302, 307, 308]) {
            let cancelled = false
            const rest = createEdgeRestClient({
                fetch: async () =>
                    new Response(
                        new ReadableStream<Uint8Array>({
                            cancel() {
                                cancelled = true
                            },
                        }),
                        { status, headers: { location: "https://other.example/next" } },
                    ),
            })
            const result = await rest.request("GET", "/users/@me")
            expect(result).toMatchObject({
                ok: false,
                status,
                code: "redirect_blocked",
                headers: { location: "https://other.example/next" },
            })
            expect(cancelled).toBe(true)
        }

        let opaqueCancelled = false
        const opaqueRest = createEdgeRestClient({
            fetch: async () =>
                ({
                    type: "opaqueredirect",
                    status: 0,
                    ok: false,
                    headers: new Headers(),
                    body: new ReadableStream<Uint8Array>({
                        cancel() {
                            opaqueCancelled = true
                        },
                    }),
                }) as unknown as Response,
        })
        const opaqueResult = await opaqueRest.request("GET", "/users/@me")
        expect(opaqueResult).toMatchObject({
            ok: false,
            status: 0,
            code: "redirect_blocked",
        })
        expect(opaqueCancelled).toBe(true)
    })
})

describe("dist/edge.js transitive zero-dependency audit", () => {
    test("dist/edge.js has zero transitive node:*, ws, effect or neverthrow imports", () => {
        const fullPath = resolve(distRoot, "edge.js")
        expect(existsSync(fullPath), "dist/edge.js must be built before running edge audit").toBe(true)
        const externals = collectTransitiveExternalImports(fullPath)
        for (const [spec, fromFiles] of externals) {
            const forbidden =
                spec.startsWith("node:") ||
                spec === "ws" ||
                spec === "effect" ||
                spec.startsWith("effect/") ||
                spec === "neverthrow"
            expect(forbidden, `edge.js must not transitively import ${spec} (from ${fromFiles.join(", ")})`).toBe(false)
        }
        expect(externals.size, "edge.js must have zero external dependencies").toBe(0)
    })
})
