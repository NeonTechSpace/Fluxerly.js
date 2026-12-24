---
title: Build edge workers, dashboards and previews
navTitle: Edge & dashboards
description: Use the zero-dependency core and Fetch-only edge entry points in Cloudflare Workers, Convex, SSR dashboards and browser previews
search:
    - cloudflare workers
    - convex
    - ssr dashboard
    - browser preview
    - edge oauth
    - edge webhook
    - edge rest
    - fluxer markdown
    - renderCard
    - pkce
---

Full bot processes connect to the Fluxer [gateway](/docs/glossary/#gateway) on Node.js, while web dashboards, OAuth callbacks, webhook relays and browser previews often run in Cloudflare Workers, Convex actions, server-rendered web routes, Deno, Bun or browsers. Fluxerly ships two lightweight entry points for those runtimes without Node.js built-ins, `ws`, Effect or `neverthrow`:

- `@neontechspace/fluxerly/core`: Pure constants, permission calculators, CDN asset URLs, formatting, snowflakes, colors, link builders, Web Crypto PKCE helpers, the Fluxer Markdown AST parser, the adaptive card renderer and the form-friendly message validator with zero external dependencies
- `@neontechspace/fluxerly/edge`: Everything from `/core` plus Fetch-only instance discovery, OAuth, webhook and REST clients that retain no shared cross-request I/O state

## Choose core or edge

| Workload | Entry point | Network I/O |
| --- | --- | --- |
| Permission math, CDN URLs, Markdown previews, card rendering and form validation | `@neontechspace/fluxerly/core` | None |
| Workers-safe `/.well-known/fluxer` discovery, OAuth login, webhook sends and lightweight REST calls | `@neontechspace/fluxerly/edge` | Web-standard `fetch` |
| Persistent gateway sessions, sharding, caches and prefix commands | `@neontechspace/fluxerly` or `@neontechspace/fluxerly/effect` | Node.js HTTP and WebSocket |

Every async network call in `@neontechspace/fluxerly/edge` returns a discriminated `EdgeResult<T>` (`{ ok: true, status, data, headers, rateLimit? }` or `{ ok: false, status, code, message, retryAfterMs?, providerCode?, headers?, rateLimit? }`) instead of throwing on expected HTTP, timeout, rate-limit or transport failures. Misconfiguration, such as an invalid base URL or malformed client ID, throws `ConfigurationError` synchronously when the client is constructed

## Calculate permissions and labels

Dashboards frequently check whether a member or role set can manage a community or channel without opening a gateway connection. The `calculatePermissionsForRoles` helper from `@neontechspace/fluxerly/core` evaluates Fluxer's exact role union, overwrite precedence, thread inheritance and channel-type applicability masks from role and channel snapshots without building a `GuildMember` record, while `permissionBits` inspects flags and formats Fluxer's UI labels:

```ts
import {
    Permissions,
    calculatePermissionsForRoles,
    permissionBits,
    type GuildChannel,
    type GuildRole,
    type PermissionName,
} from "@neontechspace/fluxerly/core"

export function auditDashboardRoleAccess(
    guildId: string,
    roleIds: readonly string[],
    roles: readonly GuildRole[],
    required: readonly PermissionName[],
    channel?: GuildChannel,
) {
    const effective = calculatePermissionsForRoles({
        guild: { id: guildId },
        roleIds,
        roles,
        ...(channel === undefined ? {} : { channel }),
    })

    const canManageCommunity = permissionBits.has(effective, "ManageGuild")
    const isAdmin = (effective & Permissions.Administrator) === Permissions.Administrator
    const missing = permissionBits.missing(effective, required)

    return {
        canManageCommunity,
        isAdmin,
        decimalBits: permissionBits.toDecimal(effective),
        missingLabels: missing.map((name) => permissionBits.label(name)),
    }
}
```

When a dashboard also holds a full `Guild` and `GuildMember` snapshot, `calculatePermissions` from `@neontechspace/fluxerly/core` includes owner overrides and member-specific channel overwrites synchronously

## Build Fluxer CDN asset URLs

Use `assets` from `@neontechspace/fluxerly/core` to build avatars, icons, banners, emojis and sticker URLs for hosted Fluxer without hand-coding CDN paths or transform queries. For a self-hosted instance, pass the instance's `media` and `staticCdn` origins to `createInstanceAssets(media, staticCdn)`, or read `discovered.assets` directly from `discoverEdgeInstance`:

```ts
import {
    AssetFormats,
    AssetQualities,
    assets,
    type Guild,
    type GuildEmoji,
    type User,
} from "@neontechspace/fluxerly/core"

export function buildProfileAssets(
    user: Pick<User, "id" | "avatar">,
    guild: Pick<Guild, "id" | "icon">,
    emoji: Pick<GuildEmoji, "id" | "animated">,
) {
    return {
        // Falls back to Fluxer's static default avatar when user.avatar is null
        avatarUrl: assets.displayAvatar(user, {
            size: 128,
            format: AssetFormats.Webp,
            quality: AssetQualities.High,
        }),
        guildIconUrl: assets.guildIcon(guild, { size: 256 }),
        emojiUrl: assets.emoji(emoji, { size: 64 }),
    }
}
```

Requesting `AssetFormats.Png` or `AssetFormats.Jpeg` for an animated asset throws `AssetUrlError` unless `animated: false` requests a still frame

## Run Workers-safe instance discovery and OAuth

Edge platforms isolate I/O objects to the request that created them, so a cached discovery promise shared across requests can fail inside Cloudflare Workers. The `discoverEdgeInstance` helper reads `/.well-known/fluxer` per request using `redirect: "manual"`, verifies that any redirect keeps the `/.well-known/fluxer` path (and matches `allowedRedirectOrigins` when supplied), bounds response bytes and enforces an explicit `AbortSignal` timeout

Create an edge OAuth client inside each request handler with `createEdgeOAuthClient`. Its `createPkce()` and `createState()` methods (also exported standalone from `/core` as `createPkcePair` and `createOAuthState`) run synchronously on Web Crypto randomness with zero Node.js `crypto` imports:

```ts
import {
    OAuthScopes,
    createEdgeOAuthClient,
    discoverEdgeInstance,
    permissionBits,
} from "@neontechspace/fluxerly/edge"

export interface EdgeAuthEnv {
    readonly clientId: string
    readonly clientSecret: string
    readonly redirectUri: string
    readonly instanceOrigin?: string
}

export async function startEdgeOAuthLogin(env: EdgeAuthEnv) {
    const discovered = await discoverEdgeInstance(env.instanceOrigin ?? "https://fluxer.com", {
        timeoutMs: 8_000,
    })
    if (!discovered.ok) return discovered

    const oauthClient = createEdgeOAuthClient({
        clientId: env.clientId,
        clientSecret: env.clientSecret,
        instance: discovered.data,
    })

    const state = oauthClient.createState()
    const pkce = oauthClient.createPkce()
    const authorizeUrl = oauthClient.authorizeUrl({
        redirectUri: env.redirectUri,
        scopes: [OAuthScopes.Identify, OAuthScopes.Guilds, OAuthScopes.Bot],
        state,
        codeChallenge: pkce.challenge,
        permissions: permissionBits.from(["ViewChannel", "SendMessages", "ReadMessageHistory"]),
    })

    // Store state and pkce.verifier in an HttpOnly cookie or short-lived KV record before redirecting
    return { ok: true as const, authorizeUrl, state, codeVerifier: pkce.verifier }
}

export async function completeEdgeOAuthCallback(
    env: EdgeAuthEnv,
    code: string,
    codeVerifier: string,
) {
    const discovered = await discoverEdgeInstance(env.instanceOrigin ?? "https://fluxer.com")
    if (!discovered.ok) return discovered

    const oauthClient = createEdgeOAuthClient({
        clientId: env.clientId,
        clientSecret: env.clientSecret,
        instance: discovered.data,
    })

    const tokens = await oauthClient.exchangeCode({
        code,
        redirectUri: env.redirectUri,
        codeVerifier,
    })
    if (!tokens.ok) return tokens

    const [user, guilds] = await Promise.all([
        oauthClient.fetchCurrentUser(tokens.data.accessToken),
        oauthClient.fetchCurrentUserGuilds(tokens.data.accessToken, { limit: 100 }),
    ])
    if (!user.ok) return user
    if (!guilds.ok) return guilds

    return {
        ok: true as const,
        tokens: tokens.data,
        user: user.data,
        manageableGuilds: guilds.data.filter(
            (guild) => guild.owner || permissionBits.has(guild.permissions, "ManageGuild"),
        ),
    }
}
```

Keep `clientSecret` and `codeVerifier` strictly on the server or Worker side, and verify the callback `state` against the one-use record before calling `exchangeCode`. For self-hosted instances, cache the plain JSON `discovered.data.endpoints` object in KV or memory rather than an active promise, and pass `instance: { endpoints }` into `createEdgeOAuthClient` on later requests

## Send webhooks and call REST from edge functions

Use `createEdgeWebhookClient` (or `createEdgeWebhookClient.fromUrl`) for status alerts, form submissions and release notifications from serverless functions, and `createEdgeRestClient` for targeted Bot or Bearer REST requests without starting a full bot client:

```ts
import {
    EmbedBuilder,
    createEdgeRestClient,
    createEdgeWebhookClient,
} from "@neontechspace/fluxerly/edge"

export async function postDeploymentNotice(webhookUrl: string, releaseTag: string) {
    const webhook = createEdgeWebhookClient.fromUrl(webhookUrl, { timeoutMs: 10_000 })
    const embed = new EmbedBuilder()
        .title(`Deployed ${releaseTag}`)
        .description("Edge health checks passed")
        .color("#22d3ee")

    return await webhook.send({ embeds: [embed] })
}

export async function fetchGuildRolesFromEdge(botToken: string, guildId: string) {
    const rest = createEdgeRestClient({
        token: botToken,
        authScheme: "Bot",
        timeoutMs: 10_000,
    })

    const result = await rest.request<readonly { readonly id: string; readonly name: string }[]>(
        "GET",
        `/guilds/${guildId}/roles`,
    )
    if (!result.ok) {
        if (result.code === "rate_limit") {
            return { retryAfterMs: result.retryAfterMs ?? 5_000, roles: null }
        }
        return { errorCode: result.code, status: result.status, roles: null }
    }
    return { roles: result.data, remaining: result.rateLimit?.remaining }
}
```

Both `createEdgeWebhookClient` and `createEdgeRestClient` return `EdgeResult<T>` with parsed `rateLimit` headers and never retry automatically. When `result.code === "rate_limit"`, wait at least `result.retryAfterMs` or return HTTP 429 to the caller instead of looping

## Parse Fluxer Markdown and render adaptive cards

Dashboard message editors and transcript viewers can render untrusted Fluxer message content safely with `parseFluxerMarkdown` and `resolveMentions` from `@neontechspace/fluxerly/core`. The parser returns a deeply frozen AST without synthesizing HTML strings, keeps unsafe URI schemes such as `javascript:`, `data:` and `http:` as plain `text` nodes, and turns only validated `https://` URLs into `link` nodes. Code blocks and inline code follow Fluxer's own rules, so a preview shows as code what the app shows as code

To preview or publish structured announcements that work both with rich embeds and in text-only channels, `renderCard` splits field values over 1,024 characters into continued fields, spills excess fields or combined embed text over 6,000 characters across multiple embeds and messages, and defaults `allowedMentions` to `AllowedMentions.none`. A code block that has to be cut closes in one part and opens again in the next. Before submitting a dashboard form, `validateMessageInput` checks Fluxer's exact limits and returns structured `{ path, code, message }` issues without throwing:

```ts
import {
    parseFluxerMarkdown,
    renderCard,
    resolveMentions,
    validateMessageInput,
    type FluxerMarkdownNode,
} from "@neontechspace/fluxerly/core"

function flattenPreviewText(nodes: readonly FluxerMarkdownNode[]): string {
    return nodes
        .map((node) => {
            switch (node.type) {
                case "text":
                    return node.value
                case "inlineCode":
                case "codeBlock":
                    return node.code
                case "link":
                    return node.label
                case "mention":
                    return `${node.kind === "channel" ? "#" : "@"}${node.id}`
                case "customEmoji":
                    return `:${node.name}:`
                case "timestamp":
                    return `<t:${node.unixSeconds}:${node.style}>`
                default:
                    return flattenPreviewText(node.children)
            }
        })
        .join("")
}

export function previewDashboardAnnouncement(rawMarkdown: string, canEmbed: boolean) {
    const resolved = resolveMentions(rawMarkdown, {
        channels: { "200": "announcements" },
        roles: { "300": "updates" },
    })
    const ast = parseFluxerMarkdown(resolved)
    const rendered = renderCard(
        {
            title: "Maintenance Window",
            description: resolved,
            color: "#38bdf8",
            fields: [
                { name: "Impact", value: "Gateway reconnects take a few seconds", inline: true },
                { name: "Channel", value: "<#200>", inline: true },
            ],
            footer: "Status dashboard",
        },
        { mode: canEmbed ? "embed" : "text", maxTextLength: 2_000 },
    )

    const issues = rendered.messages.flatMap((message) => validateMessageInput(message))
    return {
        plainPreview: flattenPreviewText(ast),
        messages: rendered.messages,
        issues,
    }
}
```

For full Node.js webhook management, OAuth token introspection and bot-side workflows, see [Webhooks & OAuth](/docs/webhooks-and-oauth/). For bot-side permission audits, idempotent panels and health probes, see [Production patterns](/docs/production-patterns/)
