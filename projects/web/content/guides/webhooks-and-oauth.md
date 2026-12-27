---
title: Send webhook messages and authorize users
navTitle: Webhooks & OAuth
description: Send messages through a webhook, including into threads and forum channels, and use the OAuth code grant with PKCE to get a user's consent
---

Fluxerly works with three kinds of credentials. A bot token runs the bot: It reads community resources and receives gateway events. A [webhook](/docs/glossary/#webhook) token lets an application post and manage that webhook's messages in its channel, without a bot. [OAuth](/docs/glossary/#oauth) lets an application ask a user for consent to access their account data

## Send through a configured webhook

A token-authenticated webhook is an incoming webhook, identified by `WebhookType.Incoming`

Store the incoming webhook ID and token in application configuration, like the bot token, or pass a complete Fluxer webhook URL directly to `createWebhookClient.fromUrl(url, options?)`. To inspect a URL locally first, `parseWebhookUrl(url)` extracts `{ id, token, instance?, apiBaseUrl? }` without a request and sets `instance` automatically for self-hosted Fluxer URLs

Channel-level `ViewChannel` and `ManageWebhooks` suffice for channel webhook operations, including reading an existing incoming webhook's metadata and redacted `WebhookCredentials` with `client.webhooks.fetchCredentials(id)`, while listing all webhooks across a community with `client.webhooks.fetchForGuild` requires community-level `ManageWebhooks`

```ts
import { createWebhookClient, type WebhookClientOptions } from "@neontechspace/fluxerly"

export async function sendWebhookMessage(
    credentials: WebhookClientOptions,
    content: string,
) {
    const webhook = createWebhookClient(credentials)
    try {
        return await webhook.send(content)
    } finally {
        await webhook.shutdown()
    }
}
```

Or build the client straight from a webhook URL (including self-hosted origins):

```ts
import { createWebhookClient } from "@neontechspace/fluxerly"

export async function sendToWebhookUrl(url: string, content: string) {
    const webhook = createWebhookClient.fromUrl(url)
    try {
        return await webhook.send(content)
    } finally {
        await webhook.shutdown()
    }
}
```

The `send` method takes a plain string for a text-only message, or an object with other fields such as `embeds` or `tts`, and `editMessage` accepts the same forms to change a sent message. By default `send` passes `wait=true` and returns a [Result](/docs/glossary/#result) holding the created `Message`. Pass `{ wait: false }` when the caller does not need the created message back so Fluxer answers HTTP 204 and the Result resolves with `void`

Webhook sends through the SDK explicitly disable notifications unless `allowedMentions` allows them. A raw webhook send that omits `allowed_mentions` allows user mentions

Webhook edits never notify anyone. Without `allowedMentions`, an edit that changes only flags keeps the stored mentions, and an edit with new text or embeds stores the user mentions in the resulting text, but no role or everyone mentions. Pass `allowedMentions` to choose them, such as `{ roles: [roleId] }` to keep a mentioned role or `AllowedMentions.none` to store none. Combining listed IDs with `everyone: true` or `"all"` fails before the edit is sent

For repeated sends, create one client per webhook, reuse it and shut it down when sending stops, as the [last section](/docs/webhooks-and-oauth/#wire-it-up) shows

<details>
<summary>Follower webhooks and unknown kinds</summary>

A follower webhook has `WebhookType.ChannelFollower` and delivers [published announcements](/docs/announcement-channels/). It has no token, so `createWebhookClient` cannot use it. Bot clients can rename, move or delete it but cannot change its avatar. Handle `type: "unknown"` when reading a webhook kind this SDK version does not know

</details>

<details>
<summary>Failures, retries and credentials</summary>

Creating the client checks and copies the credentials locally without a request, and throws `ConfigurationError` if they are malformed. If a send fails with a `WebhookOperationError` whose `outcome` is `"unknown"`, Fluxer may already have posted the message, so check for it before sending again. The [reliability guide](/docs/reliability/) explains these uncertain writes

A send, reply or forward can supply `nonce` for best-effort duplicate suppression through the same webhook for five minutes. Use an application operation ID, not a new value for each attempt. Nonces do not guarantee exactly-once delivery, and omission sends no nonce. A forward can instead supply its nonce in `messageReference.source`, but supplying both locations fails before any request

A forward copies its source message, so it carries no new text, embeds, uploads or stickers. As in Fluxer, it may still carry null, empty or blank `content`, empty `embeds`, `attachments` and `stickerIds` lists, and null `stickerIds`, which the SDK sends as given. Other text, an embed, an upload or a sticker fails with reason `input` before any request

Webhook sends, replies and forum posts accept `tts: true`, while webhook forwards reject `tts` with reason `input` before any request because forwards copy their source message. A rejected webhook token also logs one `rest.rejected` Warn record, even when the application handles the Result. The client prints Info and above to the console, and its `logging` option takes the same settings as a bot client's [logging](/docs/logging/)

Shutdown releases the SDK's copy of the credentials and ends its active requests. It does not delete the webhook on Fluxer, and the application must still protect its stored credentials

</details>

In an [Effect](/docs/glossary/#effect) application, a scope gives the webhook client the same lifetime. `Effect.scoped` shuts it down after success, failure or interruption

```ts
import { Effect } from "effect"
import { createWebhookClient } from "@neontechspace/fluxerly/effect"

export function sendWebhookMessageWithEffect(id: string, token: string, content: string) {
    return Effect.scoped(
        Effect.gen(function* () {
            const webhook = yield* createWebhookClient({ id, token })
            return yield* webhook.send(content)
        }),
    )
}
```

Keep this helper inside the application runtime shown in [the Effect bot guide](/docs/effect-first-bot/). The scope owns only this webhook client and leaves any bot client with its existing owner

Fluxer also accepts notifications from GitHub, Slack, Instatus and LibreDesk at the webhook's URL with `/github`, `/slack`, `/instatus` or `/libredesk` added, and turns them into messages. Those services post to that URL themselves, so set them up in the service. The SDK does not send them

## Post into threads and forum channels

A webhook posts into its own channel by default. To reach a [thread](/docs/threads/) of that channel, including a forum post, set `threadId` on the message. To start a new post in a forum or media channel instead, set `threadName`, and optionally `appliedTagIds`

```ts
import type { WebhookClient } from "@neontechspace/fluxerly"

export async function announceRelease(webhook: WebhookClient, version: string, tagIds: string[]) {
    // The result is the first message of the new post, and its channelId is the post's ID
    const first = await webhook.send({
        content: `Release ${version} is out`,
        threadName: `Release ${version}`,
        appliedTagIds: tagIds,
    })
    if (first.isErr()) return first
    return await webhook.send({ content: "Notes follow in this thread", threadId: first.value.channelId })
}
```

A webhook that belongs to a forum or media channel must use exactly one of `threadName` and `threadId` on every message, and Fluxer rejects a message with neither. A webhook in a text channel needs neither, and Fluxer rejects `threadName` there

The SDK checks the combinations that it can see before any request: A message cannot combine `threadName` and `threadId`, `appliedTagIds` needs `threadName`, and a reply or forward cannot start a post, because the new post holds no earlier message. A post takes at most five tags. Fluxer rejects an unknown tag, a `moderated` tag (a webhook cannot manage threads) and a post without a tag in a channel that requires one

The `fetchMessage`, `editMessage` and `deleteMessage` methods look in the webhook's channel unless their options carry the `threadId` of the thread that holds the message

```ts
import type { WebhookClient } from "@neontechspace/fluxerly"

export async function reviseThreadNote(webhook: WebhookClient, messageId: string, threadId: string) {
    return await webhook.editMessage(messageId, "Notes moved to the wiki", { threadId })
}
```

Fluxer rejects a thread that belongs to another channel, and returns HTTP 404 (`UNKNOWN_MESSAGE`) when `fetchMessage`, `editMessage`, `deleteMessage` or a webhook forward targets a message posted by another author or outside that channel or thread. A webhook reply can reference any message in the channel or thread, and includes `referencedMessage` only when the webhook itself posted the referenced message. The bot client's `rest.request` method refuses webhook token routes, so these options are the only way to reach a thread through a webhook

## Pick an OAuth method

Every step runs on the application server, which holds the client secret. The Effect API has the same methods

| I want to | Use |
| --- | --- |
| Create a client for the application's ID and secret | [`oauth.create`](/docs/api/js-ts/oauth/#oauth-create) |
| Send a user to Fluxer's consent page | [`oauth.createState`](/docs/api/js-ts/oauth/#oauth-createstate) and [`oauth.createPkce`](/docs/api/js-ts/oauth/#oauth-createpkce), then [`authorizationUrl`](/docs/api/js-ts/oauth/#oauthclient-authorizationurl) |
| Turn the callback's code into tokens | [`exchangeCode`](/docs/api/js-ts/oauth/#oauthclient-exchangecode) |
| Get a new token pair before the access token expires | [`refresh`](/docs/api/js-ts/oauth/#oauthclient-refresh) |
| End a user's tokens for the application | [`revoke`](/docs/api/js-ts/oauth/#oauthclient-revoke) |
| Read who the user is (identity summary) | [`fetchIdentity`](/docs/api/js-ts/oauth/#oauthclient-fetchidentity) |
| Read the user's profile, premium type and, with the `email` scope, email address (`GET /users/@me`, as `OAuthUser`) | [`fetchUser`](/docs/api/js-ts/oauth/#oauthclient-fetchuser) |
| Check what a stored access token allows, without the client secret | [`fetchAuthorization`](/docs/api/js-ts/oauth/#oauthclient-fetchauthorization) |
| List the user's communities | [`fetchGuilds`](/docs/api/js-ts/oauth/#oauthclient-fetchguilds) |
| Read one community (`GET /guilds/{guild_id}`) | [`fetchGuild`](/docs/api/js-ts/oauth/#oauthclient-fetchguild) |
| Read a community's roles (`GET /guilds/{guild_id}/roles`) | [`fetchGuildRoles`](/docs/api/js-ts/oauth/#oauthclient-fetchguildroles) |
| List the user's connected accounts | [`fetchConnections`](/docs/api/js-ts/oauth/#oauthclient-fetchconnections) |
| Check whether a token is still active, with the client secret | [`introspect`](/docs/api/js-ts/oauth/#oauthclient-introspect) |
| Call any compile-time checked OAuth2 route or a raw delegated user route | [`call`](/docs/api/js-ts/oauth/#oauthclient-call) or [`request`](/docs/api/js-ts/oauth/#oauthclient-request), as [reading with a user token](/docs/webhooks-and-oauth/#reading-with-a-user-token) shows |
| Stop the client and release its copy of the secret | [`shutdown`](/docs/api/js-ts/oauth/#oauthclient-shutdown), or `await using` on Node.js 24 and 26 |

## Create a user-consent URL

OAuth sends a user to Fluxer to approve access, then back to the application's registered redirect URI with a one-use code

The application needs its client secret stored on the server, the exact registered redirect URI, an unpredictable `state` value that ties the callback to this request, and a fresh PKCE verifier and challenge, which prove that the same server finishes the exchange. Store the state and verifier together in a one-use server record before sending the user to the consent URL

The redirect URI uses HTTPS, or HTTP for a loopback host or an IP address such as a LAN address. The SDK handles it as Fluxer does: It removes U+000C and U+202E and trims surrounding whitespace, then sends that text in the consent URL, which Fluxer compares exactly with the registered redirect URIs. The code exchange sends the URL's standard form, such as `https://example.test/` for `https://example.test`, because Fluxer keeps that form with the code

```ts
import { oauth, OAuthScopes, type OAuthConfig } from "@neontechspace/fluxerly"

export async function prepareOAuthAuthorization(
    config: OAuthConfig,
    redirectUri: string,
    state: string,
) {
    const client = oauth.create(config)
    try {
        const pkce = oauth.createPkce()
        const authorization = await client.authorizationUrl({
            redirectUri,
            scopes: [OAuthScopes.Identify],
            state,
            codeChallenge: pkce.challenge,
        })

        return authorization.map((url) => ({ url, codeVerifier: pkce.verifier }))
    } finally {
        await client.shutdown()
    }
}
```

The web server redirects the user's browser to the returned URL and keeps the returned verifier with the matching state. Never put the verifier or client secret in the URL, browser code or logs. Request scopes with the `OAuthScopes` constants. Fluxer's consent page currently ignores the `prompt` option, so a returning user sees the consent screen again even with `prompt: "none"`. Keep a session of the application's own to avoid sending the user through consent on every visit

<details>
<summary>Asking to add the bot through OAuth</summary>

Adding `OAuthScopes.Bot` to the scopes asks the user to add the bot through the consent flow. Fluxer's consent flow decides where the bot is added, and community, channel and permission values in the URL are only suggestions

</details>

## Validate the callback before exchanging its code

When Fluxer redirects the user back, the callback handler compares the returned state with the unused record from the previous step. Only on a match, consume that record and exchange the callback's code, using the original verifier and the same redirect URI from the record. Pass it as it was passed to `authorizationUrl`, and the SDK sends the standard form that Fluxer kept with the code

```ts
import { oauth, type OAuthConfig } from "@neontechspace/fluxerly"

export async function exchangeValidatedOAuthCode(
    config: OAuthConfig,
    redirectUri: string,
    code: string,
    codeVerifier: string,
) {
    const client = oauth.create(config)
    try {
        return await client.exchangeCode({
            code,
            redirectUri,
            codeVerifier,
        })
    } finally {
        await client.shutdown()
    }
}
```

A successful exchange returns a token pair. Store it in the application's protected token store. The granted scopes can differ from the requested ones

<details>
<summary>Refreshes and failed exchanges</summary>

Coordinate refreshes and replace the stored token pair as a whole, because a successful refresh can also replace the refresh token.
An exchange code works once. A timeout, cancellation or lost response after the request was sent can leave the outcome unknown, because Fluxer may have used the code. Start a new consent flow instead of repeating that exchange

</details>

A rejected client ID or secret also logs one `rest.rejected` Warn record, while a rejected user access token is only returned, because it concerns one user. The OAuth client accepts the same `logging` option as a bot client. At Debug, each OAuth request logs one `rest.request` record with its method, route, status and duration, never its query, form, body or `Authorization` value

To check a stored access token without the client secret, `fetchAuthorization` reads what the user authorized: The application, the granted scopes, when the token expires and, with the `identify` scope, the user. A rejected, expired or revoked token fails with reason `rejected` and HTTP 401

The `fetchIdentity`, `fetchUser`, `fetchAuthorization`, `fetchGuilds`, `fetchGuild`, `fetchGuildRoles`, `fetchConnections` and `introspect` methods are reads. Their failures set `details.read`, so `errors.isRetryable` can identify a transient failure without implying that tokens changed. OAuth requests are never retried automatically. Exchange, refresh and revoke requests with an unknown outcome remain unsafe to repeat. Discovery and OAuth transport failures retain only sanitized causes, including a safe transport code such as `ECONNRESET` when available, not the original error text

The default API returns expected webhook and OAuth failures as `Result` values. Handle an `Err` where the helper is called, for example by logging `describeError(result.error)`, and never log the webhook token, client secret or verifier. Operation details are in the [webhook client reference](/docs/api/js-ts/invites-and-webhooks/#webhookclient) and the [OAuth client reference](/docs/api/js-ts/oauth/#oauthclient)

Revoking a token revokes every access and refresh token for that user and application, so the user's other sessions with the application stop working too

### Reading with a user token

OAuth requests use the access token as a Bearer credential. Pass only the token, without the `Bearer` prefix. The SDK requires 1 through 4,096 printable ASCII characters without spaces. Unsupported HTTP header characters fail validation before dispatch

The dedicated OAuth helpers decode `fetchIdentity`, `fetchUser` (`GET /users/@me`, returning `OAuthUser`), `fetchAuthorization`, `fetchGuilds`, `fetchGuild` (`GET /guilds/{guild_id}`), `fetchGuildRoles` (`GET /guilds/{guild_id}/roles`) and `fetchConnections` (returning `UserConnection[]`, aliased as `OAuthConnection`, with `ConnectionTypes` and `ConnectionVisibilityFlags`) into frozen SDK types. For any other compile-time checked OAuth2 route in `OAuthRestRoutes`, call `oauthClient.call(accessToken, route, ...)` instead of a bot client's `client.rest.call` (which always sends the bot token). For a route newer than the SDK, call `oauthClient.request(accessToken, { method: "GET", path })`

`OAuthUser` holds only what Fluxer tells an application about the user: The public account, the profile and the premium type, plus the email address with the `email` scope. Without that scope, `email` is `null` and `verified` is absent. Fluxer leaves out every other private field or fills it with the same placeholder for every account, such as `false` for two-factor authentication, so `fetchUser` does not return them. A `call` to `GET /users/@me` still returns those placeholders

```ts
import type { OAuthClient } from "@neontechspace/fluxerly"

export async function readGuildSummaryWithUserToken(oauthClient: OAuthClient, accessToken: string, guildId: string) {
    const [user, guild, roles] = await Promise.all([
        oauthClient.fetchUser(accessToken),
        oauthClient.fetchGuild(accessToken, guildId),
        oauthClient.fetchGuildRoles(accessToken, guildId),
    ])
    if (user.isErr()) return user
    if (guild.isErr()) return guild
    if (roles.isErr()) return roles
    return { username: user.value.username, guildName: guild.value.name, roleCount: roles.value.length }
}
```

Both `call` and `request` reuse the OAuth client's instance discovery, concurrency limit, timeout, 1 MiB response cap and secret masking without retaining or logging the access token. Community routes need the `guilds` scope, and the current-user route needs `identify`, plus `email` for email fields

For `call` and `request`, check the returned status and validate the body before relying on it, since the SDK neither decodes custom route payloads at runtime nor retries OAuth requests. Keep the access token out of logs, error messages and URLs

## Wire it up

Create the webhook client once before starting `runBot`, use it from commands or handlers and shut it down in `finally` when the bot stops. The permission guard checks the channel of the incoming message, so the second guard accepts the command only in that channel

```ts
import { createWebhookClient, guards, runBot } from "@neontechspace/fluxerly"

const id = process.env.FLUXER_WEBHOOK_ID
const token = process.env.FLUXER_WEBHOOK_TOKEN
if (!id || !token) throw new Error("Set FLUXER_WEBHOOK_ID and FLUXER_WEBHOOK_TOKEN")
const webhook = createWebhookClient({ id, token })
try {
    await runBot({
        token: process.env.FLUXER_BOT_TOKEN,
        commands: {
            prefix: "!",
            commands: {
                announce: {
                    description: "Post an announcement through the webhook",
                    guard: [
                        guards.requirePermissions(["ManageWebhooks"]),
                        async ({ message, signal }) => {
                            const target = await webhook.fetch({ signal })
                            if (target.isErr()) throw target.error
                            const inChannel = message.channelId === target.value.channelId
                            return inChannel || { deny: "Send this command in the webhook's channel" }
                        },
                    ],
                    arguments: { text: { type: "text", rest: true } },
                    execute: async ({ values, reply, signal }) => {
                        const posted = await webhook.send(values.text, { signal })
                        return posted.isErr() ? posted : reply("Announcement posted")
                    },
                },
            },
        },
    })
} finally {
    await webhook.shutdown()
}
```

OAuth does not belong in the bot runner. The consent redirect and the callback are web requests, so the OAuth helpers run in the application's web server, which can be a separate process from the bot. Create the OAuth client there, and pass anything the bot needs to know through the application's own storage
