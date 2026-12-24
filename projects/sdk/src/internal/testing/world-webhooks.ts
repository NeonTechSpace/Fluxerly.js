/**
 * Fluxer's webhook rules for TestWorld: Names, avatars, tokens, and what a webhook read or audit entry shows.
 * Follows fluxer_api/src/api/webhook/{WebhookService,WebhookModel}.ts and
 * fluxer_common/js/fluxer-schema/src/domains/webhook/WebhookRequestSchemas.ts at dceea4e2.
 * Invariant: The recorded request masks a webhook token, so the transport passes the token beside it and only the token
 * check reads it. Zero Node.js, Effect or Buffer imports so TestWorld stays browser-safe.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { WebhookType } from "../../webhooks.js"
import { base64Image, clearsImage } from "../decode/primitives.js"
import { normalizeText } from "../text-normalize.js"
import type { WireAuditLogChange, WireUser, WireWebhook } from "./fixtures.js"
import type { TestRequest } from "./types.js"
import { WorldRefusal } from "./world-permissions.js"

export const maxChannelWebhooks = 15
export const maxGuildWebhooks = 1000
/** Mentions a webhook message notifies when its request does not choose any */
export const webhookMentions = Object.freeze({ parse: Object.freeze(["users"]) })

export const isIncoming = (webhook: WireWebhook) => webhook.type === WebhookType.Incoming

const maskedToken = "[redacted]"
const requestTokens = new WeakMap<TestRequest, string>()

/** Keep the webhook token of a request, whose record shows a mask in its place */
export function rememberWebhookToken(request: TestRequest, pathname: string): void {
    const token = /\/webhooks\/\d+\/([^/]+)/.exec(pathname)?.[1]
    if (token !== undefined) requestTokens.set(request, token)
}

/**
 * Whether a request carries the webhook's token. A test that hands its own copy of a recorded request to the world has
 * only the mask, which says nothing about the token, so it passes
 */
export function carriesToken(request: TestRequest, webhook: WireWebhook): boolean {
    const token = requestTokens.get(request) ?? request.path.split("/")[3]
    return token === webhook.token || (token === maskedToken && !requestTokens.has(request))
}

export function readWebhookName(value: unknown, path: string): string {
    if (typeof value !== "string") throw WorldRefusal.field(path, "INVALID_FORMAT")
    const name = normalizeText(value)
    if (name.length < 1 || name.length > 80) throw WorldRefusal.field(path, "WEBHOOK_NAME_LENGTH_INVALID")
    return name
}

/** Eight hexadecimal digits standing for an image, as in Fluxer's avatar hashes. One image always gives one hash */
function imageHash(image: string): string {
    let hash = 0x811c9dc5
    for (let index = 0; index < image.length; index++)
        hash = Math.imul(hash ^ image.charCodeAt(index), 0x01000193) >>> 0
    return hash.toString(16).padStart(8, "0")
}

/** The avatar hash an uploaded image gets, or null when the request clears the avatar or sets none */
export function readWebhookAvatar(value: unknown): string | null {
    if (value === undefined || clearsImage(value)) return null
    if (!base64Image(value)) throw WorldRefusal.field("avatar", "INVALID_BASE64_FORMAT")
    return imageHash(value)
}

/** The author a webhook message shows, with the name and avatar its request may replace for this message */
export function webhookAuthor(webhook: WireWebhook, body: Record<string, unknown>): WireUser {
    const { username, avatar_url: avatar } = body
    return Object.freeze({
        id: webhook.id,
        username: username == null || username === "" ? webhook.name : readWebhookName(username, "username"),
        discriminator: "0000",
        global_name: null,
        avatar: typeof avatar === "string" && avatar !== "" ? imageHash(avatar) : webhook.avatar,
        avatar_color: null,
        flags: 0,
        bot: true,
    })
}

/** A webhook as the bot reads it. Only an incoming webhook has a token to show */
export function webhookResponse(webhook: WireWebhook): WireWebhook {
    const { token, ...rest } = webhook
    return Object.freeze(isIncoming(webhook) && token !== undefined ? { ...rest, token } : rest)
}

/** A webhook as its own token reads it, without the account that created it */
export function webhookTokenResponse(webhook: WireWebhook): WireWebhook {
    const { user: _, ...rest } = webhook
    return Object.freeze(rest)
}

/** The webhook records Fluxer lists beside the audit entries that name them */
export const auditedWebhook = ({ id, type, guild_id, channel_id, name, avatar }: WireWebhook) =>
    Object.freeze({ id, type, guild_id, channel_id, name, avatar_hash: avatar })

/** Audit changes between two states of a webhook. A new or deleted one lists every field */
export function webhookChanges(before?: WireWebhook, after?: WireWebhook): WireAuditLogChange[] {
    const facts = (webhook: WireWebhook | undefined): Record<string, unknown> =>
        webhook ? { ...auditedWebhook(webhook), creator_id: webhook.user?.id ?? null } : {}
    const [old, next] = [facts(before), facts(after)]
    return Object.keys({ ...old, ...next })
        .filter((key) => !before || !after || old[key] !== next[key])
        .map((key) => ({
            key,
            ...(before ? { old_value: old[key] } : {}),
            ...(after ? { new_value: next[key] } : {}),
        }))
}
