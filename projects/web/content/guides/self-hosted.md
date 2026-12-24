---
title: Connect to a self-hosted Fluxer instance
navTitle: Self-hosted Fluxer
description: Point clients, webhooks, OAuth, CLI checks and custom transports at a self-hosted or local Fluxer instance
search:
    - self hosted
    - custom instance
    - instance url
    - private fluxer server
---

Omitting the `instance` option connects Fluxerly to hosted Fluxer. Passing `instance: { url }` points a bot client, webhook client, OAuth client or supervisor at a self-hosted Fluxer server instead. On first use, the SDK reads `/.well-known/fluxer` from that origin without credentials, validates every advertised service address and keeps the resolved snapshot for that client's lifetime without background refreshes

Select only a trusted Fluxer instance, because its advertised API and gateway origins receive the bot's token or webhook secret. Discovery follows at most three validated unauthenticated redirects, and requests that send credentials never follow redirects

## Point a bot at a self-hosted instance

Pass `instance` to `runBot` or `createClient`. The `url` must be an absolute HTTPS origin without a path beyond `/`, query string, fragment or embedded credentials

```ts
import { runBot } from "@neontechspace/fluxerly"

await runBot({
    token: process.env.FLUXER_BOT_TOKEN,
    instance: {
        url: process.env.FLUXER_INSTANCE_URL ?? "https://fluxer.example",
    },
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }) => reply("Pong!") },
        },
    },
})
```

For a local development server served over plain HTTP and WS, opt in explicitly with `allowInsecure: true`:

```ts
import { createClient } from "@neontechspace/fluxerly"

const client = createClient({
    token: process.env.FLUXER_BOT_TOKEN,
    instance: {
        url: "http://127.0.0.1:8080",
        allowInsecure: true,
    },
})
```

Hosted Fluxer rejects embed URLs, link-channel URLs and webhook avatars whose host lacks a top-level domain, such as `localhost`. A bot client or webhook client configured with a custom `instance` skips only that top-level-domain rule locally and lets the target server decide

## Inspect discovered endpoints and limits

Call `client.instance.resolve()` to read the frozen `ResolvedInstance` snapshot from `/.well-known/fluxer` explicitly, for example during startup checks or to build instance-bound asset and installation URLs

```ts
import type { Client } from "@neontechspace/fluxerly"

export async function inspectInstance(client: Client) {
    const resolved = await client.instance.resolve()
    if (resolved.isErr()) return resolved

    const info = resolved.value
    return {
        version: info.version,
        apiCodeVersion: info.apiCodeVersion,
        apiPublic: info.endpoints.apiPublic,
        gateway: info.endpoints.gateway,
        presignedUploads: info.presignedAttachmentUploads,
        proxyAttachments: info.proxyAttachmentsThroughApi,
        discoveryEnabled: info.discoveryEnabled,
        pendingApprovalMessage: info.registration?.pendingApprovalMessage,
        limitRules: info.limits?.rules.length ?? 0,
    }
}
```

The resolved object exposes every service fact the SDK needs from discovery:

- **Server versions (`version` and `apiCodeVersion`):** The server version string (or `null` when omitted) and the discovery code-version number (not the `/v1` API path version)
- **Service bases (`endpoints`):** Validated bases for `apiPublic`, `gateway`, `media`, `staticCdn`, `webapp` and `invite`, plus optional instance endpoints such as `api`, `apiClient`, `apiTransport`, `uploadRelay`, `marketing`, `docs`, `admin` and `gift`
- **Instance limits (`limits`):** Instance limit rules advertised by discovery (`version`, `traitDefinitions`, `rules` and `defaultsHash`), or `null` when omitted
- **Registration** gives the sign-up policy in `registration.mode`. When accounts need approval, display `registration.pendingApprovalMessage` as plain text. A value of `null` selects the default notice. Older instances can omit this field
- **Instance configuration and branding** can include `appPublic.branding`, `community`, `services`, `captcha`, `gif`, `sso`, `push`, `notice`, `agePolicy` and `guildBadges`
- **URL builders (`assets` and `links`):** Pure URL builders bound to this instance's media, static CDN and web application bases instead of hosted Fluxer

A `WebhookClient` exposes the same `webhook.instance.resolve()` helper. Neither method refreshes discovery after the first successful resolution, so an operator's endpoint change takes effect only on a new client. On a bot client, `client.instance.fetchBadges({ version? })` reads community badges (passing `version` lets Fluxer serve a cached catalog), and `client.instance.fetchExperiments({ etag? })` fetches active feature experiments with conditional `If-None-Match` / HTTP 304 support (`modified: false` when unchanged)

The Fluxer app now warns about sign-in tokens independently of experiment assignments. When `result.modified` is true, current servers report `result.assignments.tokenSendWarning?.enabled` as `true` for everyone. Older instances can report `false` or omit the assignment. The SDK does not scan or block bot messages based on this flag

## Verify credentials and build install links

Use the CLI's `--instance` flag to check a self-hosted bot token on demand or build an offline installation link for that origin

Run one opt-in read-only verification against `GET /users/@me` and `GET /gateway/bot`:

```sh
npx --no fluxerly verify --instance https://fluxer.example
```

The `verify` command never retries after HTTP 429 and never prints token values. Add `--json` for structured output or `--timeout 15s` to adjust the verification run deadline

Build an installation link offline for the same instance:

```sh
npx --no fluxerly invite 1234567890123456789 --permissions ViewChannel,SendMessages,ReadMessageHistory --instance https://fluxer.example
```

Inside application code, use `resolved.links.installation(applicationId, { permissions })` from `client.instance.resolve()` so the URL automatically follows the instance's advertised web application base

## Use webhooks, OAuth and supervision on a self-hosted instance

Incoming webhook URLs carry the target host alongside the webhook ID and token. Use `parseWebhookUrl` to inspect the parts or `createWebhookClient.fromUrl` to construct a client directly:

```ts
import { createWebhookClient, orThrow, parseWebhookUrl } from "@neontechspace/fluxerly"

const url = process.env.FLUXER_WEBHOOK_URL ?? ""
const parsed = parseWebhookUrl(url)
// parsed holds { id, token, instance: { url: "https://fluxer.example" } } for self-hosted URLs

const webhook = createWebhookClient.fromUrl(url)
try {
    orThrow(await webhook.send("Deployment finished"))
} finally {
    await webhook.shutdown()
}
```

When a webhook URL points at hosted Fluxer, `parseWebhookUrl` omits `instance`. When it points at any other host, both `parseWebhookUrl` and `createWebhookClient.fromUrl` populate `instance` with the URL's origin. The path before `/webhooks` can be anything, because an operator chooses the API address, and `parseWebhookUrl` returns it as `apiBaseUrl` when it is not `/api`. The [Edge webhook client](/docs/edge-and-dashboards/)'s `fromUrl` uses that address directly, while the other webhook clients read the API address from the instance's discovery document. Both `parseWebhookUrl` and `createWebhookClient.fromUrl` require `https://` URLs. For a plain HTTP local development server, pass `{ id, token, instance: { url: "http://127.0.0.1:8080", allowInsecure: true } }` to `createWebhookClient` instead

Standalone OAuth clients and supervisors with automatic shard counting accept the same `instance` option:

```ts
import { oauth, supervisor } from "@neontechspace/fluxerly"

const instance = { url: "https://fluxer.example" }

const oauthClient = oauth.create({
    clientId: process.env.FLUXER_CLIENT_ID ?? "",
    clientSecret: process.env.FLUXER_CLIENT_SECRET ?? "",
    instance,
})

const workers = supervisor.create({
    entry: new URL("./shard-worker.js", import.meta.url),
    token: process.env.FLUXER_BOT_TOKEN,
    totalShards: "auto",
    processes: 2,
    instance,
})
```

Each supervised child also needs `clientOptions: { instance }` in `supervisor.child.run` so child REST and gateway traffic uses the same instance as the parent's shard count

## Supply a custom transport

Pass `transport` when requests or gateway sockets must travel through a custom proxy, private TLS trust store or instrumented wrapper. The option works on `createClient`, `runBot`, `createWebhookClient`, `oauth.create` and `supervisor.create` (for `totalShards: "auto"`)

```ts
import { createClient, type WebSocketLike, type WebSocketOptions } from "@neontechspace/fluxerly"

export function createProxiedClient(webSocket: (url: string, options: WebSocketOptions) => WebSocketLike) {
    return createClient({
        token: process.env.FLUXER_BOT_TOKEN,
        instance: { url: "https://fluxer.example" },
        transport: {
            fetch: (input, init) => fetch(input, init),
            webSocket,
            userAgent: "MySelfHostedBot/1.0",
        },
    })
}
```

Keep these rules when supplying custom transport hooks:

- **Custom fetch (`transport.fetch`):** Must honor `init.signal` and never log or retain `Authorization` headers or webhook token paths
- **Custom WebSocket (`transport.webSocket`):** Supported on bot clients only (rejected by HTTP-only webhook, OAuth and supervisor transports). Receives the validated gateway WebSocket URL with Fluxer's protocol query already attached and returns a `WebSocketLike` socket (such as a `ws` client configured with a proxy agent)
- **Custom user agent (`transport.userAgent`):** Replaces the default `User-Agent` header sent on HTTP discovery and API requests

See [configuration](/docs/configuration/) for connection, timeout and retry settings that pair with custom instances
