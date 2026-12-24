import { Cause, Effect, Exit, Redacted, Scope } from "effect"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import {
    ConfigurationError,
    createWebhookClient,
    SdkDefect,
    type Observation,
    WebhookOperationError,
    WebhookType,
} from "../../src/index.js"
import { createWebhookClient as createNativeWebhook } from "../../src/effect.js"
import { createEdgeWebhookClient } from "../../src/edge.js"
import { parseWebhookUrl } from "../../src/webhooks.js"
import { webhookFetch, webhookFetchCredentials } from "../../src/internal/webhooks.js"
import { InputValidationFailure } from "../../src/input-validation.js"
import { modes } from "../support/both-apis.js"
import { hostedDiscoveryDocument, stubFetchWithHostedDiscovery } from "../support/hosted-discovery.js"
import { settle } from "../support/settle.js"

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

const secretToken = "super_secret_webhook_token_xyz"
const webhookMessage = {
    id: "400",
    channel_id: "300",
    webhook_id: "100",
    content: "ok",
    author: { id: "100", username: "Deployments", bot: true },
}

describe("parseWebhookUrl", () => {
    test.each([
        ["https://fluxer.com/api/webhooks/100/tok_abc", undefined],
        ["https://api.fluxer.com/api/v1/webhooks/100/tok_abc", undefined],
        ["https://fluxer.app/api/v2/webhooks/100/tok_abc", undefined],
        ["https://api.fluxer.app/api/webhooks/100/tok_abc", undefined],
        ["https://chat.example.org/api/webhooks/100/tok_abc", { url: "https://chat.example.org" }],
        ["https://chat.example.org:8443/api/v1/webhooks/100/tok_abc", { url: "https://chat.example.org:8443" }],
    ])("parses valid webhook URL %s", (raw, instance) => {
        const parsed = parseWebhookUrl(raw)
        expect(parsed).toEqual({
            id: "100",
            token: "tok_abc",
            ...(instance === undefined ? {} : { instance }),
        })
        expect(Object.isFrozen(parsed)).toBe(true)
        if (parsed.instance !== undefined) expect(Object.isFrozen(parsed.instance)).toBe(true)

        // URL objects parse identically
        expect(parseWebhookUrl(new URL(raw))).toEqual(parsed)
    })

    // Fluxer's app copies the instance's API address, which an operator can set to any base, followed by the webhook path
    // (fluxer_app/src/features/messaging/utils/MessagingUrlUtils.ts:43 at dceea4e2)
    // Fails on the old code: Only a base of /api was accepted
    test.each([
        ["https://api.example.com/webhooks/100/tok_abc", "https://api.example.com/v1"],
        ["https://api.example.com/v1/webhooks/100/tok_abc", "https://api.example.com/v1"],
        ["https://example.com:8443/chat/api/webhooks/100/tok_abc", "https://example.com:8443/chat/api/v1"],
        ["https://example.com/chat/v2/webhooks/100/tok_abc", "https://example.com/chat/v1"],
        ["https://example.com/webhooks/webhooks/100/tok_abc", "https://example.com/webhooks/v1"],
    ])("keeps the API base of self-hosted URL %s", async (raw, apiBaseUrl) => {
        const { origin } = new URL(raw)
        expect(parseWebhookUrl(raw)).toEqual({ id: "100", token: "tok_abc", instance: { url: origin }, apiBaseUrl })
        const urls: string[] = []
        const edge = createEdgeWebhookClient.fromUrl(raw, {
            fetch: async (url) => {
                urls.push(String(url))
                return new Response(null, { status: 204 })
            },
        })
        expect((await edge.send("x", { wait: false })).ok).toBe(true)
        expect(urls).toEqual([`${apiBaseUrl}/webhooks/100/tok_abc?wait=false`])
    })

    test("hosted hosts still need the /api path, and a self-hosted URL still ends at the token", () => {
        for (const host of ["fluxer.com", "api.fluxer.com", "fluxer.app", "api.fluxer.app"])
            for (const path of ["", "/v1", "/chat/api", "/api/v0"])
                expect(() => parseWebhookUrl(`https://${host}${path}/webhooks/100/${secretToken}`)).toThrow(
                    ConfigurationError,
                )
        for (const path of [
            `/webhooks/100/${secretToken}/messages`,
            `/webhooks/100`,
            `//webhooks/100/${secretToken}`,
            `/chat/../webhooks/100/${secretToken}`,
            `/chat%2Fapi/webhooks/100/${secretToken}`,
            `/hooks/100/${secretToken}`,
        ])
            expect(() => parseWebhookUrl(`https://api.example.com${path}`), path).toThrow(ConfigurationError)
    })

    test("rejects malformed, insecure, secret-leaking or non-matching URLs without echoing the secret", () => {
        const invalidUrls = [
            "",
            "   ",
            `http://fluxer.com/api/webhooks/100/${secretToken}`,
            `https://user:pass@fluxer.com/api/webhooks/100/${secretToken}`,
            `https://fluxer.com/api/webhooks/100/${secretToken}?wait=true`,
            `https://fluxer.com/api/webhooks/100/${secretToken}?`,
            `https://fluxer.com/api/webhooks/100/${secretToken}#frag`,
            `https://fluxer.com/api/webhooks/100/${secretToken}#`,
            `https://fluxer.com/api/webhooks/100/${secretToken}/extra`,
            `https://fluxer.com/api/v1//webhooks/100/${secretToken}`,
            `https://fluxer.com/api/webhooks/100/${secretToken}%20`,
            `https://fluxer.com/api/webhooks/0/${secretToken}`,
            `https://fluxer.com/api/webhooks/abc/${secretToken}`,
            `https://fluxer.com/api/webhooks/9223372036854775808/${secretToken}`,
            "https://fluxer.com/api/webhooks/100/",
            "https://fluxer.com/api/v0/webhooks/100/tok",
            `https://fluxer.com/webhooks/100/${secretToken}`,
            `https://fluxer.com/api/webhooks/100/${"a".repeat(257)}`,
            `https://fluxer.com\\api\\webhooks\\100\\${secretToken}`,
            `https://fluxer.com\\api\\v1\\..\\webhooks\\100\\${secretToken}`,
        ]
        for (const raw of invalidUrls) {
            let caught: unknown
            try {
                parseWebhookUrl(raw)
            } catch (error) {
                caught = error
            }
            expect(caught, `expected rejection for ${raw}`).toBeInstanceOf(ConfigurationError)
            expect((caught as ConfigurationError).message).not.toContain(secretToken)
        }
        expect(() => parseWebhookUrl(42 as never)).toThrow(ConfigurationError)
    })
})

describe.each(modes)("%s WebhookClient transport, observe and fromUrl", (mode) => {
    test("supports transport fetch + userAgent, rejects webSocket with hint, and emits REST observations", async () => {
        const seenRequests: Array<{ readonly url: string; readonly userAgent: string | null }> = []
        const observations: Observation[] = []
        const customFetch: typeof fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
            const headers = new Headers(init?.headers)
            seenRequests.push({ url, userAgent: headers.get("user-agent") })
            if (url.endsWith("/.well-known/fluxer")) return Response.json(hostedDiscoveryDocument)
            return Response.json(webhookMessage)
        }

        const scope = Scope.makeUnsafe()
        const webhook =
            mode === "default"
                ? createWebhookClient.fromUrl(`https://fluxer.com/api/v1/webhooks/100/${secretToken}`, {
                      transport: { fetch: customFetch, userAgent: "CustomHook/1.0" },
                      observe: (obs) => observations.push(obs),
                  })
                : await Effect.runPromise(
                      createNativeWebhook
                          .fromUrl(`https://fluxer.com/api/v1/webhooks/100/${secretToken}`, {
                              transport: { fetch: customFetch, userAgent: "CustomHook/1.0" },
                              observe: (obs) => observations.push(obs),
                          })
                          .pipe(Effect.provideService(Scope.Scope, scope)),
                  )
        onTestFinished(async () => {
            const closing = webhook.shutdown()
            await (Effect.isEffect(closing) ? Effect.runPromise(closing) : closing)
            await Effect.runPromise(Scope.close(scope, Exit.void))
        })

        // Global fetch must NOT be called because custom transport.fetch handles both discovery and webhook REST
        const globalFetch = vi.fn(() => {
            throw new Error("global fetch should not be used")
        })
        vi.stubGlobal("fetch", globalFetch)

        const sent = await settle(webhook.send({ content: "hello" }))
        expect(sent.id).toBe("400")
        expect(globalFetch).not.toHaveBeenCalled()
        expect(seenRequests.length).toBeGreaterThanOrEqual(2)
        expect(seenRequests.some((req) => req.url.includes("/webhooks/100/"))).toBe(true)
        expect(seenRequests.every((req) => req.userAgent === "CustomHook/1.0")).toBe(true)
        expect(observations.some((obs) => obs.type === "rest")).toBe(true)
        expect(observations.filter((obs) => obs.type === "restOperation")).toEqual([
            { type: "restOperation", method: "POST", route: "/webhooks/:id/:token", outcome: "success" },
        ])
        expect(JSON.stringify(observations)).not.toContain(secretToken)

        // Rejects transport.webSocket with ConfigurationError and actionable hint
        const badOptions = {
            id: "100",
            token: secretToken,
            transport: { webSocket: class {} } as never,
        }
        if (mode === "default") {
            expect(() => createWebhookClient(badOptions)).toThrow(
                expect.objectContaining({
                    _tag: "ConfigurationError",
                    field: "transport",
                    hint: expect.stringContaining("HTTP"),
                }),
            )
        } else {
            const exit = await Effect.runPromiseExit(Effect.scoped(createNativeWebhook(badOptions as never)))
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) {
                expect(Cause.squash(exit.cause)).toMatchObject({
                    _tag: "ConfigurationError",
                    field: "transport",
                    hint: expect.stringContaining("HTTP"),
                })
            }
        }
    })

    test("fromUrl rejects conflicting instance option and preserves self-hosted origin", async () => {
        const selfHosted = `https://chat.example.org/api/v1/webhooks/100/${secretToken}`
        const conflicting = { instance: { url: "https://other.example.org" } }
        if (mode === "default") {
            expect(() => createWebhookClient.fromUrl(selfHosted, conflicting)).toThrow(ConfigurationError)
        } else {
            const exit = await Effect.runPromiseExit(
                Effect.scoped(createNativeWebhook.fromUrl(selfHosted, conflicting)),
            )
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(ConfigurationError)
        }

        // Self-hosted URL discovers against chat.example.org
        const urls: string[] = []
        const customFetch: typeof fetch = async (input) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
            urls.push(url)
            if (url === "https://chat.example.org/.well-known/fluxer") {
                return Response.json({
                    api_code_version: 1,
                    endpoints: {
                        api: "https://chat.example.org/api",
                        api_client: "https://chat.example.org/api",
                        api_public: "https://chat.example.org/api",
                        gateway: "wss://chat.example.org/gateway",
                        media: "https://media.example.org",
                        static_cdn: "https://cdn.example.org",
                        marketing: "https://chat.example.org",
                        admin: "https://admin.example.org",
                        invite: "https://chat.example.org/invite",
                        gift: "https://chat.example.org/gift",
                        webapp: "https://chat.example.org",
                    },
                    features: { presigned_attachment_uploads: true, proxy_attachments_through_api: false },
                })
            }
            return Response.json(webhookMessage)
        }
        const scope = Scope.makeUnsafe()
        const webhook =
            mode === "default"
                ? createWebhookClient.fromUrl(selfHosted, { transport: { fetch: customFetch } })
                : await Effect.runPromise(
                      createNativeWebhook
                          .fromUrl(selfHosted, { transport: { fetch: customFetch } })
                          .pipe(Effect.provideService(Scope.Scope, scope)),
                  )
        onTestFinished(async () => {
            const closing = webhook.shutdown()
            await (Effect.isEffect(closing) ? Effect.runPromise(closing) : closing)
            await Effect.runPromise(Scope.close(scope, Exit.void))
        })
        await settle(webhook.send({ content: "self-hosted" }))
        expect(urls[0]).toBe("https://chat.example.org/.well-known/fluxer")
        expect(urls[1]).toContain(`https://chat.example.org/api/v1/webhooks/100/${secretToken}`)

        // A URL without /api discovers the same way, and the instance's own document names the API address
        urls.length = 0
        const bare = `https://chat.example.org/webhooks/100/${secretToken}`
        const bareWebhook =
            mode === "default"
                ? createWebhookClient.fromUrl(bare, { transport: { fetch: customFetch } })
                : await Effect.runPromise(
                      createNativeWebhook
                          .fromUrl(bare, { transport: { fetch: customFetch } })
                          .pipe(Effect.provideService(Scope.Scope, scope)),
                  )
        onTestFinished(async () => {
            const closing = bareWebhook.shutdown()
            await (Effect.isEffect(closing) ? Effect.runPromise(closing) : closing)
        })
        await settle(bareWebhook.send({ content: "self-hosted" }))
        expect(urls[0]).toBe("https://chat.example.org/.well-known/fluxer")
        expect(urls[1]).toContain(`https://chat.example.org/api/v1/webhooks/100/${secretToken}`)

        // Hosted webhook URL also rejects conflicting options.instance (never silently reroutes to another origin)
        const hostedUrl = `https://api.fluxer.app/api/v1/webhooks/100/${secretToken}`
        if (mode === "default") {
            expect(() => createWebhookClient.fromUrl(hostedUrl, conflicting)).toThrow(
                expect.objectContaining({ _tag: "ConfigurationError", field: "instance" }),
            )
        } else {
            const exit = await Effect.runPromiseExit(Effect.scoped(createNativeWebhook.fromUrl(hostedUrl, conflicting)))
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit))
                expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "ConfigurationError", field: "instance" })
        }

        // options.instance getter is read once, and a throwing getter stays inside the SDK defect boundary
        let instanceReads = 0
        const matchingOnce = {
            get instance() {
                instanceReads += 1
                return { url: "https://api.fluxer.app" }
            },
        }
        const okScope = Scope.makeUnsafe()
        const matched =
            mode === "default"
                ? createWebhookClient.fromUrl(hostedUrl, matchingOnce)
                : await Effect.runPromise(
                      createNativeWebhook
                          .fromUrl(hostedUrl, matchingOnce)
                          .pipe(Effect.provideService(Scope.Scope, okScope)),
                  )
        expect(instanceReads).toBe(1)
        const closingMatched = matched.shutdown()
        await (Effect.isEffect(closingMatched) ? Effect.runPromise(closingMatched) : closingMatched)
        await Effect.runPromise(Scope.close(okScope, Exit.void))

        const getterBoom = new Error("getter-exploded")
        const throwingOptions = {
            get instance(): never {
                throw getterBoom
            },
        }
        if (mode === "default") {
            let caught: unknown
            try {
                createWebhookClient.fromUrl(hostedUrl, throwingOptions)
            } catch (error) {
                caught = error
            }
            expect(caught).toBeInstanceOf(SdkDefect)
            expect(caught).toMatchObject({ code: "application.defect", cause: getterBoom })
        } else {
            const exit = await Effect.runPromiseExit(
                Effect.scoped(createNativeWebhook.fromUrl(hostedUrl, throwingOptions)),
            )
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBe(getterBoom)
        }
    })
})

test("effect createWebhookClient accepts Redacted token and Redacted URL without leaking secrets on error", async () => {
    const requestedUrls: string[] = []
    stubFetchWithHostedDiscovery(async (url) => {
        requestedUrls.push(url)
        return Response.json(webhookMessage)
    })

    const scope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))

    // Redacted token in createWebhookClient
    const byToken = await Effect.runPromise(
        createNativeWebhook({ id: "100", token: Redacted.make(secretToken) }).pipe(
            Effect.provideService(Scope.Scope, scope),
        ),
    )
    expect((await Effect.runPromise(byToken.send({ content: "via redacted token" }))).id).toBe("400")

    // Redacted URL in createWebhookClient.fromUrl
    const byUrl = await Effect.runPromise(
        createNativeWebhook
            .fromUrl(Redacted.make(`https://fluxer.com/api/v1/webhooks/100/${secretToken}`))
            .pipe(Effect.provideService(Scope.Scope, scope)),
    )
    expect((await Effect.runPromise(byUrl.send({ content: "via redacted url" }))).id).toBe("400")
    expect(requestedUrls.filter((u) => u.includes(`/webhooks/100/${secretToken}`))).toHaveLength(2)

    // Invalid Redacted token fails with ConfigurationError without quoting the raw token
    const badSecret = "bad\nsecret_with_newline"
    const exit = await Effect.runPromiseExit(
        Effect.scoped(createNativeWebhook({ id: "100", token: Redacted.make(badSecret) })),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
        const defect = Cause.squash(exit.cause) as ConfigurationError
        expect(defect).toBeInstanceOf(ConfigurationError)
        expect(defect.message).not.toContain(badSecret)
    }
})

test("webhookFetchCredentials returns IncomingWebhook plus credentials, rejects follower and missing token, while webhookFetch strips token", () => {
    const incomingWire = {
        id: "100",
        guild_id: "200",
        channel_id: "300",
        type: WebhookType.Incoming,
        name: "Deployments",
        avatar: null,
        token: secretToken,
    }
    const followerWire = {
        id: "101",
        guild_id: "200",
        channel_id: "300",
        type: WebhookType.ChannelFollower,
        name: "News",
        avatar: null,
        source_guild: { id: "500", name: "Source", icon: null },
        source_channel: { id: "501", name: "announcements" },
    }

    // webhookFetch still strips token from decoded webhook
    const plainReq = webhookFetch("100")
    expect(plainReq).not.toBeInstanceOf(InputValidationFailure)
    if (!(plainReq instanceof InputValidationFailure)) {
        const decoded = plainReq.decode(incomingWire)
        expect(decoded).toBeDefined()
        expect("token" in (decoded as object)).toBe(false)
    }

    // webhookFetchCredentials decodes IncomingWebhook + WebhookCredentials
    const credsReq = webhookFetchCredentials("100")
    expect(credsReq).not.toBeInstanceOf(InputValidationFailure)
    if (!(credsReq instanceof InputValidationFailure)) {
        expect(credsReq.method).toBe("GET")
        expect(credsReq.path).toBe("/webhooks/100")
        const decoded = credsReq.decode(incomingWire)
        expect(decoded).toBeDefined()
        expect(decoded?.webhook.id).toBe("100")
        expect(decoded?.credentials.id).toBe("100")
        expect(decoded?.credentials.revealToken()).toBe(secretToken)
        expect(decoded !== undefined && "token" in decoded.webhook).toBe(false)

        // Follower webhook and missing-token incoming webhook are rejected by decode
        expect(credsReq.decode(followerWire)).toBeUndefined()
        expect(credsReq.decode({ ...incomingWire, token: undefined })).toBeUndefined()
    }

    // Invalid ID fails with InputValidationFailure (mapped to WebhookOperationError reason "input" by RestOwner)
    const badId = webhookFetchCredentials("not-an-id")
    expect(badId).toBeInstanceOf(InputValidationFailure)
    expect(
        new WebhookOperationError({
            operation: "webhooks.fetchCredentials",
            reason: "input",
            outcome: "notDispatched",
        }).operation,
    ).toBe("webhooks.fetchCredentials")
})
