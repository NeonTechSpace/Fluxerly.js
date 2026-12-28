/**
 * Web-standard Fetch client for Cloudflare Workers, Convex, Next.js, TanStack Start, Deno, Bun and browsers.
 * Re-exports the zero-dependency universal core together with Workers-safe instance discovery, OAuth, webhook and
 * lightweight REST clients. Contains zero Node built-in, WebSocket, Effect or neverthrow imports and retains no shared
 * cross-request I/O state
 *
 * @packageDocumentation
 */
import { createInstanceAssets, type AssetHelpers } from "./assets.js"
import { EmbedBuilder, MessageBuilder } from "./builders.js"
import type { EmbedInput } from "./embeds.js"
import { ConfigurationError } from "./errors.js"
import { createInstanceLinks, type LinkHelpers } from "./helpers.js"
import type {
    InstanceAgePolicy,
    InstanceAppPublic,
    InstanceBuiltInGuildBadge,
    InstanceBuiltInGuildBadgeImages,
    InstanceCaptcha,
    InstanceCommunity,
    InstanceDiscoveryGuildBadge,
    InstanceDomainMigration,
    InstanceEndpoints,
    InstanceGif,
    InstanceLimitFilters,
    InstanceLimitRule,
    InstanceLimits,
    InstanceNotice,
    InstanceOptions,
    InstancePush,
    InstanceRegistration,
    InstanceServices,
    InstanceSso,
} from "./instance.js"
import { AllowedMentions, MessageFlags, type MessageNonce, type PollInput, type MessagePoll } from "./messages.js"
import { encodePoll, decodePoll } from "./internal/polls.js"
import { embedColorExplanation, keptEmbed, parseEmbedColor } from "./internal/embed-input.js"
import { InputValidationFailure, unsupportedKeyFailure } from "./input-validation.js"
import {
    createPkce,
    createState,
    type OAuthAuthorization,
    type OAuthIdentity,
    type OAuthPkce,
    type OAuthScope,
    type OAuthTokens,
} from "./oauth.js"
import { parseWebhookUrl } from "./webhooks.js"
import { identifier, inputId, inputIds, int32, optionalNullableText, record } from "./internal/decode/primitives.js"
import { parseOptionalDiscoveryFields } from "./internal/instance-discovery.js"
import { normalizeText } from "./internal/text-normalize.js"
import { platformHttpTransport, withUserAgent, type HttpTransport } from "./internal/transport/http.js"
import { defaultUserAgent, userAgentMaxLength, validUserAgent } from "./internal/transport/user-agent.js"

export * from "./core.js"

const hostedOrigin = "https://fluxer.com"
const hostedApiBase = "https://fluxer.com/api/v1"
const discoveryPath = "/.well-known/fluxer"
const defaultDiscoveryTimeoutMs = 15_000
const defaultRequestTimeoutMs = 30_000
const defaultMaxDiscoveryBytes = 1_048_576
const defaultMaxOAuthBytes = 1_048_576
const defaultMaxRestBytes = 16_777_216
const maxTimeoutMs = 2_147_483_647
const maxDiscoveryRedirectsLimit = 5
const maxPermissionBits = (1n << 64n) - 1n
const maxOAuthTokenLength = 4_096
const bearerAccessTokenPattern = /^[\u0021-\u007e]{1,4096}$/
const restTokenPattern = /^[\u0021-\u007e]+$/
const dotSegmentPattern = /^(?:\.|%2e){1,2}$/i
const headerNamePattern = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const headerUnsafeValuePattern = /[\r\n\0]/
// oxlint-disable-next-line no-control-regex -- rejects ASCII control characters and non-ByteString values in HTTP headers
const httpHeaderUnsafeValuePattern = /[\u0000-\u0008\u000a-\u001f\u007f]|[^\u0000-\u00ff]/
const forbiddenEdgeHeaders = /* @__PURE__ */ new Set([
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "upgrade",
    "proxy-authorization",
    "authorization",
    "cookie",
])
const validOAuthScopes = /* @__PURE__ */ new Set<string>(["identify", "email", "guilds", "connections", "bot"])
const webhookTokenPattern = /^[A-Za-z0-9_-]{1,256}$/
const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

// ---------------------------------------------------------------------------
// Shared edge transport, rate-limit and result contracts
// ---------------------------------------------------------------------------

/**
 * Fetch-compatible HTTP function accepted by edge helpers and clients
 *
 * @category Edge
 */
export type EdgeFetch = (url: string, init: RequestInit) => Promise<Response>

/**
 * HTTP methods supported by createEdgeRestClient
 *
 * @category Edge
 */
export type EdgeHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD"

/**
 * Response body decoding mode for createEdgeRestClient
 *
 * @category Edge
 */
export type EdgeRestResponseType = "auto" | "json" | "text"

/**
 * Parsed Fluxer rate-limit metadata extracted from HTTP response headers or a 429 body
 *
 * @category Edge
 */
export interface EdgeRateLimitInfo {
    /** Server-assigned bucket key when provided */
    readonly bucket?: string
    /** Requests permitted in the current rate-limit window */
    readonly limit?: number
    /** Remaining requests in the current rate-limit window */
    readonly remaining?: number
    /** Milliseconds until the current bucket resets */
    readonly resetAfterMs?: number
    /** Server-requested retry delay in milliseconds when rate-limited */
    readonly retryAfterMs?: number
    /** Whether Fluxer marked the rate limit as global */
    readonly global?: boolean
}

/**
 * Machine-readable failure classification returned by edge network operations
 *
 * @category Edge
 */
export type EdgeErrorCode =
    | "invalid_input"
    | "network"
    | "timeout"
    | "aborted"
    | "rate_limit"
    | "http_error"
    | "invalid_response"
    | "redirect_blocked"
    | "response_too_large"

/**
 * Successful response returned by an edge helper or client
 *
 * @category Edge
 */
export interface EdgeOkResult<T> {
    /** Discriminator indicating the request succeeded */
    readonly ok: true
    /** Accepted HTTP status code */
    readonly status: number
    /** Decoded response payload */
    readonly data: T
    /** Lower-cased response header map */
    readonly headers: Readonly<Record<string, string>>
    /** Parsed rate-limit headers when present */
    readonly rateLimit?: EdgeRateLimitInfo
}

/**
 * Structured failure returned by an edge helper or client without throwing on expected network or HTTP errors
 *
 * @category Edge
 */
export interface EdgeErrorResult {
    /** Discriminator indicating the request failed */
    readonly ok: false
    /** HTTP status code when a response was received, otherwise 0 */
    readonly status: number
    /** Machine-readable failure classification */
    readonly code: EdgeErrorCode
    /** Safe human-readable failure summary without credentials or raw response bodies */
    readonly message: string
    /** Server-requested retry delay in milliseconds when available */
    readonly retryAfterMs?: number
    /** Recognized Fluxer or OAuth error code when supplied in a JSON error response */
    readonly providerCode?: string
    /** Lower-cased response headers when a response was received */
    readonly headers?: Readonly<Record<string, string>>
    /** Parsed rate-limit headers when present */
    readonly rateLimit?: EdgeRateLimitInfo
}

/**
 * Discriminated result union returned by every async edge network operation
 *
 * @category Edge
 */
export type EdgeResult<T> = EdgeOkResult<T> | EdgeErrorResult

/**
 * Per-request timeout and cancellation settings accepted by edge operations
 *
 * @category Edge
 */
export interface EdgeRequestOptions {
    /** Per-request timeout in milliseconds, from 1 through 2,147,483,647 */
    readonly timeoutMs?: number
    /** Optional caller AbortSignal to cancel the request */
    readonly signal?: AbortSignal
}

/**
 * Options for discoverEdgeInstance
 *
 * @category Edge
 */
export interface EdgeDiscoverOptions extends EdgeRequestOptions {
    /** Permit HTTP and WS URLs for an explicitly selected local or self-hosted instance. Defaults to false */
    readonly allowInsecure?: boolean
    /** Maximum unauthenticated discovery redirects to follow, from 0 through 5. Defaults to 3 */
    readonly maxRedirects?: number
    /** Optional explicit origin allowlist (such as ["https://fluxer.com"]) restricting redirect destinations */
    readonly allowedRedirectOrigins?: readonly string[]
    /** Custom Fetch-compatible HTTP transport */
    readonly fetch?: EdgeFetch
    /** Custom User-Agent header value */
    readonly userAgent?: string
}

/**
 * Validated Fluxer instance metadata returned by discoverEdgeInstance
 *
 * @category Edge
 */
export interface EdgeDiscoveredInstance {
    /** Integer Fluxer API code version advertised in the discovery document */
    readonly apiCodeVersion: number
    /** Advertised server version string, or null when omitted */
    readonly version: string | null
    /** Validated service endpoint base URLs */
    readonly endpoints: InstanceEndpoints
    /** Whether discovery permits presigned attachment uploads */
    readonly presignedAttachmentUploads: boolean
    /** Whether discovery advertises API-proxied attachment downloads */
    readonly proxyAttachmentsThroughApi: boolean
    /** Whether community directory discovery is enabled on this instance */
    readonly discoveryEnabled: boolean
    /** Whether new listings and changes to existing listings are paused. Defaults to false */
    readonly discoveryApplicationsPaused: boolean
    /** Whether the instance has its soundboard on. Absent while it is off, on older servers and for an invalid value */
    readonly soundboard?: boolean
    /** Whether voice channels on the instance can run on Fluxer's new voice system, which bots cannot join yet. Absent while
     * it is off, on older servers and for an invalid value
     */
    readonly fluxerVoice?: boolean
    /** Pure asset URL builders bound to this instance's media and static CDN origins */
    readonly assets: AssetHelpers
    /** Pure app URL builders bound to this instance's web application origin */
    readonly links: LinkHelpers
    /** Optional web domain migration status when announced */
    readonly domainMigration: InstanceDomainMigration | null
    /** Optional instance limit rules when announced */
    readonly limits: InstanceLimits | null
    /** Optional instance release codename */
    readonly codename?: string
    /** Optional custom badges version identifier */
    readonly customBadgesVersion?: string
    /** Optional inline community badges */
    readonly guildBadges?: readonly InstanceDiscoveryGuildBadge[]
    /** Whether inline community badges were truncated */
    readonly guildBadgesPartial?: boolean
    /** Optional built-in community badge image overrides */
    readonly builtInGuildBadgeImages?: InstanceBuiltInGuildBadgeImages
    /** Optional hidden built-in community badges */
    readonly hiddenBuiltInGuildBadges?: readonly InstanceBuiltInGuildBadge[]
    /** Optional advertised voice origins */
    readonly voiceOrigins?: readonly string[]
    /** Optional administrator maintenance notice */
    readonly notice?: InstanceNotice | null
    /** Optional captcha provider configuration */
    readonly captcha?: InstanceCaptcha
    /** Optional GIF provider configuration */
    readonly gif?: InstanceGif
    /** Optional SSO configuration */
    readonly sso?: InstanceSso
    /** Optional registration settings */
    readonly registration?: InstanceRegistration
    /** Optional community feature configuration */
    readonly community?: InstanceCommunity
    /** Optional third-party services configuration */
    readonly services?: InstanceServices
    /** Optional push notification configuration */
    readonly push?: InstancePush
    /** Optional public application configuration */
    readonly appPublic?: InstanceAppPublic
    /** Optional regional age policy configuration */
    readonly agePolicy?: InstanceAgePolicy
}

/**
 * Configuration options for createEdgeRestClient
 *
 * @category Edge
 */
export interface EdgeRestClientOptions {
    /** Bot or OAuth Bearer token sent in Authorization when configured */
    readonly token?: string
    /** Authorization scheme paired with token. Defaults to "Bot" */
    readonly authScheme?: "Bot" | "Bearer"
    /** Explicit Fluxer API v1 base URL (for example "https://fluxer.com/api/v1") */
    readonly apiBaseUrl?: string
    /** Discovered instance metadata whose endpoints.apiPublic supplies the `/v1` API base */
    readonly instance?: Pick<EdgeDiscoveredInstance, "endpoints">
    /** Permit http:// API base URLs for local or self-hosted development. Defaults to false */
    readonly allowInsecure?: boolean
    /** Default request timeout in milliseconds. Defaults to 30,000 */
    readonly timeoutMs?: number
    /** Maximum accepted response body size in bytes. Defaults to 16,777,216 (16 MiB) */
    readonly maxResponseBytes?: number
    /** Default response decoding mode. Use "auto" to inspect Content-Type, "json" to always parse JSON or "text" to return UTF-8 text. Defaults to "auto" */
    readonly responseType?: EdgeRestResponseType
    /** Custom Fetch-compatible HTTP transport */
    readonly fetch?: EdgeFetch
    /** Custom User-Agent header value */
    readonly userAgent?: string
}

/**
 * Per-call options accepted by EdgeRestClient.request
 *
 * @category Edge
 */
export interface EdgeRestRequestOptions extends EdgeRequestOptions {
    /** Optional query parameters appended in insertion order */
    readonly query?: Readonly<
        Record<string, string | number | boolean | readonly (string | number | boolean)[] | undefined>
    >
    /** Optional JSON-serializable request body for POST, PUT, PATCH or DELETE */
    readonly body?: unknown
    /** Optional additional request headers */
    readonly headers?: Readonly<Record<string, string>>
    /** Set false to omit the configured Authorization header for this request */
    readonly auth?: boolean
    /** Override the default token for this request only */
    readonly token?: string
    /** Override the default auth scheme for this request only */
    readonly authScheme?: "Bot" | "Bearer"
    /** Override the default response decoding mode for this request only */
    readonly responseType?: EdgeRestResponseType
}

/**
 * Lightweight Fetch-only Fluxer REST client returned by createEdgeRestClient
 *
 * @category Edge
 */
export interface EdgeRestClient {
    /** Normalized Fluxer API base URL targeted by this client */
    readonly apiBaseUrl: string
    /** Send one HTTP request to Fluxer and return a structured EdgeResult with parsed rate-limit headers.
     * Paths start after /v1, such as /users/@me. A /v1 prefix or a token-authenticated webhook route returns
     * invalid_input before dispatch, including percent-encoded route names. Use createEdgeWebhookClient for webhook tokens
     */
    request<T = unknown>(method: EdgeHttpMethod, path: string, options?: EdgeRestRequestOptions): Promise<EdgeResult<T>>
}

/**
 * Configuration options for createEdgeOAuthClient
 *
 * @category Edge
 */
export interface EdgeOAuthClientOptions {
    /** Decimal Fluxer application ID */
    readonly clientId: string
    /** Application client secret, required to exchange, refresh and revoke tokens. Without it, those methods return
     * invalid_input before any request, because Fluxer refuses them, while authorizeUrl and access-token reads still work
     */
    readonly clientSecret?: string
    /** Authentication style for confidential client credentials on token exchange, refresh and revocation. Use "basic" for HTTP Basic authorization or "body" for form-encoded client_id and client_secret fields. Defaults to "basic" */
    readonly clientAuthMethod?: "basic" | "body"
    /** Explicit Fluxer API v1 base URL. Defaults to "https://fluxer.com/api/v1" */
    readonly apiBaseUrl?: string
    /** Explicit Fluxer web application base URL for consent redirects. Defaults to "https://fluxer.com" */
    readonly webappUrl?: string
    /** Discovered instance metadata supplying both apiPublic and webapp bases */
    readonly instance?: Pick<EdgeDiscoveredInstance, "endpoints">
    /** Permit http:// API and web application base URLs for local or self-hosted development. Defaults to false */
    readonly allowInsecure?: boolean
    /** Default request timeout in milliseconds. Defaults to 30,000 */
    readonly timeoutMs?: number
    /** Custom Fetch-compatible HTTP transport */
    readonly fetch?: EdgeFetch
    /** Custom User-Agent header value */
    readonly userAgent?: string
}

/**
 * Input for EdgeOAuthClient.authorizeUrl
 *
 * @category Edge
 */
export interface EdgeOAuthAuthorizeInput {
    /** Registered redirect URI using HTTPS, or HTTP for loopback hosts or IP addresses */
    readonly redirectUri: string
    /** Non-empty list of Fluxer OAuth scopes */
    readonly scopes: readonly OAuthScope[]
    /** Caller-generated CSRF state token (1 through 256 characters) */
    readonly state: string
    /** S256 PKCE code challenge (43 base64url characters) paired with a stored verifier */
    readonly codeChallenge: string
    /** Optional community ID hint when requesting the bot scope */
    readonly guildId?: string
    /** Optional group-DM channel ID hint when requesting the bot scope */
    readonly channelId?: string
    /** Optional unsigned 64-bit bot permission bitfield when requesting the bot scope */
    readonly permissions?: bigint
    /** Hide community selection on the consent page when requesting the bot scope */
    readonly disableGuildSelect?: boolean
    /** Consent preference added to the URL. Fluxer's consent page currently ignores it, so users always see the consent
     * screen, even with "none" and an earlier grant
     */
    readonly prompt?: "consent" | "none"
}

/**
 * Input for EdgeOAuthClient.exchangeCode
 *
 * @category Edge
 */
export interface EdgeOAuthCodeExchangeInput {
    /** Authorization code received on the callback (1 through 256 characters) */
    readonly code: string
    /** Matching redirect URI sent in authorizeUrl */
    readonly redirectUri: string
    /** Secret PKCE verifier paired with the codeChallenge sent in authorizeUrl */
    readonly codeVerifier: string
}

/**
 * Input for EdgeOAuthClient.revokeToken
 *
 * @category Edge
 */
export interface EdgeOAuthRevokeInput {
    /** Access or refresh token to revoke (1 through 4,096 characters without control characters or surrounding whitespace) */
    readonly token: string
    /** Optional token type hint, defaulting to "refresh_token" so Fluxer checks refresh tokens then access tokens */
    readonly tokenTypeHint?: "access_token" | "refresh_token"
}

/**
 * Authenticated user record returned by EdgeOAuthClient.fetchCurrentUser from `GET /v1/users/@me`
 *
 * @category Edge
 */
export interface EdgeCurrentUser {
    /** Decimal user ID */
    readonly id: string
    /** Account username */
    readonly username: string
    /** Account discriminator string */
    readonly discriminator: string
    /** Account display name, or null when unset */
    readonly displayName: string | null
    /** Avatar asset hash, or null when unset */
    readonly avatar: string | null
    /** Dominant avatar color integer, or null when unset */
    readonly avatarColor: number | null
    /** Whether the account is a bot */
    readonly isBot: boolean
    /** Whether the account is a system account */
    readonly isSystem: boolean
    /** Public account flags when supplied */
    readonly flags?: number
    /** Email address when the token includes the email scope, null otherwise */
    readonly email?: string | null
    /** Whether the email address is verified. Present only together with an address, because Fluxer reports false for everyone without the email scope */
    readonly verified?: boolean | null
    /** Optional banner asset hash */
    readonly banner?: string | null
    /** Optional accent color integer */
    readonly accentColor?: number | null
    /** Optional profile biography */
    readonly bio?: string | null
}

/**
 * Pagination options for EdgeOAuthClient.fetchCurrentUserGuilds
 *
 * @category Edge
 */
export interface EdgeGuildListQuery {
    /** Return the lowest IDs strictly below this decimal ID, even for a former membership. Ignored when after is set */
    readonly before?: string
    /** Return the lowest IDs strictly above this decimal ID, even for a former membership */
    readonly after?: string
    /** Maximum communities to return per page, from 1 through 200 */
    readonly limit?: number
}

/**
 * Community summary item returned by EdgeOAuthClient.fetchCurrentUserGuilds from `GET /v1/users/@me/guilds`
 *
 * @category Edge
 */
export interface EdgeGuildSummary {
    /** Decimal community ID */
    readonly id: string
    /** Community name */
    readonly name: string
    /** Community icon hash, or null when unset */
    readonly icon: string | null
    /** Decimal user ID of the community owner from Fluxer's `owner_id` field, or null when omitted */
    readonly ownerId: string | null
    /** Whether the server explicitly reported boolean `owner: true` (compare `ownerId` against the current user ID on Fluxer) */
    readonly owner: boolean
    /** User's community permissions as an unsigned 64-bit bigint */
    readonly permissions: bigint
    /** Community feature strings */
    readonly features: readonly string[]
}

/**
 * Stateless Fetch-only Fluxer OAuth client returned by createEdgeOAuthClient
 *
 * @category Edge
 */
export interface EdgeOAuthClient {
    /** Generate a Web Crypto PKCE verifier and S256 challenge synchronously */
    createPkce(): OAuthPkce
    /** Generate a 256-bit Web Crypto OAuth CSRF state token synchronously */
    createState(): string
    /** Build a Fluxer OAuth2 authorization URL synchronously */
    authorizeUrl(input: EdgeOAuthAuthorizeInput): string
    /** Exchange an authorization callback code for access and refresh tokens */
    exchangeCode(input: EdgeOAuthCodeExchangeInput, options?: EdgeRequestOptions): Promise<EdgeResult<OAuthTokens>>
    /** Exchange a refresh token (1 through 4,096 characters) for a rotated token pair */
    refreshToken(refreshToken: string, options?: EdgeRequestOptions): Promise<EdgeResult<OAuthTokens>>
    /** Revoke an access or refresh token (1 through 4,096 characters) */
    revokeToken(input: EdgeOAuthRevokeInput, options?: EdgeRequestOptions): Promise<EdgeResult<void>>
    /** Fetch authorization metadata from `GET /v1/oauth2/@me` using a user access token */
    fetchTokenInfo(accessToken: string, options?: EdgeRequestOptions): Promise<EdgeResult<OAuthAuthorization>>
    /** Fetch the authenticated user's profile from `GET /v1/users/@me` */
    fetchCurrentUser(accessToken: string, options?: EdgeRequestOptions): Promise<EdgeResult<EdgeCurrentUser>>
    /** Fetch one page of the authenticated user's communities from `GET /v1/users/@me/guilds` */
    fetchCurrentUserGuilds(
        accessToken: string,
        query?: EdgeGuildListQuery,
        options?: EdgeRequestOptions,
    ): Promise<EdgeResult<readonly EdgeGuildSummary[]>>
}

/**
 * Configuration options for createEdgeWebhookClient
 *
 * @category Edge
 */
export interface EdgeWebhookClientOptions {
    /** Decimal webhook ID */
    readonly id: string
    /** Secret webhook token (1 through 256 letters, digits, underscores or hyphens) */
    readonly token: string
    /** Explicit Fluxer API v1 base URL. Defaults to "https://fluxer.com/api/v1" */
    readonly apiBaseUrl?: string
    /** Discovered instance metadata or static InstanceOptions origin */
    readonly instance?: Pick<EdgeDiscoveredInstance, "endpoints"> | InstanceOptions
    /** Permit http:// API base URLs for local or self-hosted development. Defaults to false */
    readonly allowInsecure?: boolean
    /** Default request timeout in milliseconds. Defaults to 30,000 */
    readonly timeoutMs?: number
    /** Custom Fetch-compatible HTTP transport */
    readonly fetch?: EdgeFetch
    /** Custom User-Agent header value */
    readonly userAgent?: string
}

/**
 * Options accepted by createEdgeWebhookClient.fromUrl
 *
 * @category Edge
 */
export type EdgeWebhookClientUrlOptions = Omit<EdgeWebhookClientOptions, "id" | "token">

/**
 * JSON message payload accepted by EdgeWebhookClient.send
 *
 * @category Edge
 */
export interface EdgeWebhookMessageInput {
    /** Message text, or null for embed-only sends */
    readonly content?: string | null
    /** Rich embeds as plain objects or EmbedBuilder instances. Decimal color strings are sent as numbers.
     * Invalid colors return invalid_input before dispatch
     */
    readonly embeds?: readonly (EmbedInput | EmbedBuilder)[]
    /** Mention notification settings, defaulting to AllowedMentions.none. Users and roles each accept `"all"` or up to 100 decimal IDs. A text send cannot combine listed IDs with everyone or `"all"` */
    readonly allowedMentions?: AllowedMentions
    /** Zero or any combination of MessageFlags.SuppressEmbeds and MessageFlags.SuppressNotifications. Voice messages require a file upload, which edge webhooks do not support */
    readonly flags?: number
    /** Whether to request text-to-speech delivery */
    readonly tts?: boolean
    /** Optional correlation nonce */
    readonly nonce?: MessageNonce
    /** Optional sticker IDs */
    readonly stickerIds?: readonly string[] | null
    /** Optional poll for webhook sends in a supported channel */
    readonly poll?: PollInput | null
    /** Optional sender display name override */
    readonly username?: string | null
    /** Optional sender avatar URL override */
    readonly avatarUrl?: string | null
    /** Existing thread to post into. Omit when creating a post with threadName */
    readonly threadId?: string
    /** New forum or media post title, 1 through 100 UTF-16 code units after Fluxer's normalization */
    readonly threadName?: string
    /** Up to five decimal tag IDs for a new post. Requires threadName */
    readonly appliedTagIds?: readonly string[]
}

/**
 * Edit payload accepted by EdgeWebhookClient.editMessage
 *
 * @category Edge
 */
export interface EdgeWebhookMessageEdit {
    /** Replacement message text, or null to clear text */
    readonly content?: string | null
    /** Replacement embeds as plain objects or EmbedBuilder instances. Decimal color strings are sent as numbers.
     * Empty strings count as absent. Invalid colors and embeds with no retained value return invalid_input before dispatch
     */
    readonly embeds?: readonly (EmbedInput | EmbedBuilder)[]
    /** Which mentions Fluxer stores and highlights in the edited message. Edits never notify anyone.
     * Omission leaves the setting out of the request: Without new content or embeds, the stored mentions stay, and otherwise
     * Fluxer stores the user mentions in the resulting text, but no role or everyone mentions.
     * AllowedMentions.none removes stored mentions. Users and roles each accept `"all"` or up to 100 decimal IDs.
     * Combining listed IDs with everyone or `"all"` returns invalid_input before dispatch
     */
    readonly allowedMentions?: AllowedMentions
    /** Replacement flags, either zero or any combination of MessageFlags.SuppressEmbeds and MessageFlags.SuppressNotifications */
    readonly flags?: number
}

/**
 * Per-call options for EdgeWebhookClient.send
 *
 * @category Edge
 */
export interface EdgeWebhookSendOptions extends EdgeRequestOptions {
    /** Whether to wait for the created message payload (`wait=true`, HTTP 200) or fire-and-forget (`wait=false`, HTTP 204). Defaults to true */
    readonly wait?: boolean
    /** Existing thread to post into. Must match any threadId on the message and cannot be combined with threadName */
    readonly threadId?: string
}

/**
 * Per-call options for EdgeWebhookClient.fetchMessage, editMessage and deleteMessage
 *
 * @category Edge
 */
export interface EdgeWebhookMessageOptions extends EdgeRequestOptions {
    /** Optional thread ID query parameter targeting a message inside a thread */
    readonly threadId?: string
}

/**
 * Message snapshot returned by EdgeWebhookClient operations
 *
 * @category Edge
 */
export interface EdgeWebhookMessage {
    /** Poll snapshot including only the results Fluxer returned */
    readonly poll?: MessagePoll | null
    /** Decimal message ID */
    readonly id: string
    /** Decimal channel or thread ID */
    readonly channelId: string
    /** Message text content */
    readonly content: string
    /** Webhook ID that authored the message when present */
    readonly webhookId?: string
    /** ISO 8601 creation timestamp when supplied */
    readonly createdAt?: string
    /** ISO 8601 latest edit timestamp when supplied */
    readonly editedAt?: string | null
    /** Raw embeds array returned by Fluxer */
    readonly embeds: readonly Record<string, unknown>[]
    /** Message flags when supplied */
    readonly flags?: number
}

/**
 * Stateless Fetch-only Fluxer webhook client returned by createEdgeWebhookClient
 *
 * @category Edge
 */
export interface EdgeWebhookClient {
    /** Decimal webhook ID */
    readonly id: string
    /** Send a JSON message, returning the created message when wait is true or omitted, or undefined when wait is false.
     * Attachments and message references, including those on a MessageBuilder, return invalid_input before dispatch
     */
    send(
        input: EdgeWebhookMessageInput | MessageBuilder<true> | string,
        options?: EdgeWebhookSendOptions,
    ): Promise<EdgeResult<EdgeWebhookMessage | undefined>>
    /** Fetch an existing message posted by this webhook */
    fetchMessage(messageId: string, options?: EdgeWebhookMessageOptions): Promise<EdgeResult<EdgeWebhookMessage>>
    /** Edit an existing message posted by this webhook. Unsupported fields, including attachments, return invalid_input before dispatch */
    editMessage(
        messageId: string,
        input: EdgeWebhookMessageEdit | string,
        options?: EdgeWebhookMessageOptions,
    ): Promise<EdgeResult<EdgeWebhookMessage>>
    /** Delete an existing message posted by this webhook */
    deleteMessage(messageId: string, options?: EdgeWebhookMessageOptions): Promise<EdgeResult<void>>
}

/**
 * Factory for edge webhook clients, callable with credentials or through fromUrl
 *
 * @category Edge
 */
export interface CreateEdgeWebhookClient {
    (options: EdgeWebhookClientOptions): EdgeWebhookClient
    /** Parse a Fluxer incoming webhook URL and create a Fetch-only EdgeWebhookClient for it */
    fromUrl(url: string | URL, options?: EdgeWebhookClientUrlOptions): EdgeWebhookClient
}

// ---------------------------------------------------------------------------
// Internal zero-dep HTTP helpers (all routed through internal/transport/http)
// ---------------------------------------------------------------------------

const isPlainObject = (value: unknown): boolean => typeof value === "object" && value !== null && !Array.isArray(value)

const isString = (value: unknown): value is string => typeof value === "string"

const isRecordValue = (value: unknown): value is Record<string, unknown> => isPlainObject(value)

function isDenseArrayOf<T>(value: unknown, check: (entry: unknown) => entry is T): value is readonly T[] {
    if (!Array.isArray(value)) return false
    for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index) || !check(value[index])) return false
    }
    return true
}

function validateEdgeSignal(value: unknown): AbortSignal | undefined {
    if (value === undefined) return undefined
    if (!(value instanceof AbortSignal)) {
        throw new ConfigurationError("signal", "The edge option signal must be an AbortSignal")
    }
    return value
}

function readInstanceEndpoint(instance: unknown, key: "apiPublic" | "webapp"): string {
    if (!isRecordValue(instance)) {
        throw new ConfigurationError("instance", "The edge option instance must be an object")
    }
    const endpoints = instance.endpoints
    if (!isRecordValue(endpoints)) {
        throw new ConfigurationError("instance", "The edge option instance.endpoints must be an object")
    }
    const url = endpoints[key]
    if (typeof url !== "string") {
        throw new ConfigurationError("instance", `The edge option instance.endpoints.${key} must be a URL string`)
    }
    return url
}

function validateEdgeRequestOptions(
    requestOptions: EdgeRequestOptions | undefined,
    defaultTimeout: number,
):
    | { readonly ok: true; readonly timeoutMs: number; readonly signal: AbortSignal | undefined }
    | { readonly ok: false; readonly error: EdgeErrorResult } {
    if (requestOptions !== undefined && !isPlainObject(requestOptions)) {
        return { ok: false, error: edgeError(0, "invalid_input", "Request options must be an object") }
    }
    try {
        return {
            ok: true,
            timeoutMs: validateTimeoutMs(requestOptions?.timeoutMs, defaultTimeout),
            signal: validateEdgeSignal(requestOptions?.signal),
        }
    } catch (error) {
        return {
            ok: false,
            error: edgeError(0, "invalid_input", error instanceof Error ? error.message : "Invalid request options"),
        }
    }
}

function resolveEdgeTransport(customFetch: EdgeFetch | undefined, userAgent: string | undefined): HttpTransport {
    if (customFetch !== undefined && typeof customFetch !== "function") {
        throw new ConfigurationError("fetch", "The edge option fetch must be a function")
    }
    if (userAgent !== undefined && !validUserAgent(userAgent)) {
        throw new ConfigurationError(
            "userAgent",
            `The edge option userAgent must contain 1 through ${userAgentMaxLength} printable ASCII characters without leading or trailing spaces`,
        )
    }
    const agent = userAgent === undefined ? defaultUserAgent : () => userAgent
    return withUserAgent(customFetch ?? platformHttpTransport, agent)
}

function validateTimeoutMs(value: unknown, fallback: number): number {
    if (value === undefined) return fallback
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maxTimeoutMs) {
        throw new ConfigurationError(
            "timeoutMs",
            `The edge option timeoutMs must be an integer from 1 through ${maxTimeoutMs}`,
        )
    }
    return value
}

function extractSafeRawPath(beforeQuery: string): string | undefined {
    const schemeMatch = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(beforeQuery)
    if (schemeMatch !== null) {
        const afterScheme = beforeQuery.slice(schemeMatch[0].length)
        if (!afterScheme.startsWith("//")) return undefined
        const afterSlashes = afterScheme.slice(2)
        const slashIndex = afterSlashes.indexOf("/")
        const authority = slashIndex === -1 ? afterSlashes : afterSlashes.slice(0, slashIndex)
        if (authority.length === 0 || authority.includes("@")) return undefined
        return slashIndex === -1 ? "" : afterSlashes.slice(slashIndex)
    }
    if (beforeQuery.startsWith("//")) {
        const afterSlashes = beforeQuery.slice(2)
        const slashIndex = afterSlashes.indexOf("/")
        const authority = slashIndex === -1 ? afterSlashes : afterSlashes.slice(0, slashIndex)
        if (authority.length === 0 || authority.includes("@")) return undefined
        return slashIndex === -1 ? "" : afterSlashes.slice(slashIndex)
    }
    return beforeQuery
}

function isSafeRawUrl(raw: string, allowQuery: boolean): boolean {
    // oxlint-disable-next-line no-control-regex -- rejects ASCII control characters stripped by WHATWG URL parsing
    if (raw.length === 0 || raw !== raw.trim() || /[\u0000-\u001f\u007f]/.test(raw)) return false
    if (raw.includes("\\") || raw.includes("#")) return false
    const queryIndex = raw.indexOf("?")
    if (queryIndex !== -1 && (!allowQuery || queryIndex === raw.length - 1)) return false
    const rawPath = extractSafeRawPath(queryIndex === -1 ? raw : raw.slice(0, queryIndex))
    if (rawPath === undefined) return false
    if (rawPath.length === 0) return true
    return !rawPath.split("/").some((segment) => dotSegmentPattern.test(segment))
}

/** Cuts every slash at the end. A regular expression would start again at each slash of a long run inside the text */
function withoutEndSlashes(text: string): string {
    let end = text.length
    while (text[end - 1] === "/") end--
    return text.slice(0, end)
}

function validateBaseUrl(value: unknown, field: "instance" | "configuration", allowInsecure = false): string {
    if (typeof value !== "string") {
        throw new ConfigurationError(field, "Base URL must be an absolute https:// URL")
    }
    if (!isSafeRawUrl(value, false)) {
        throw new ConfigurationError(
            field,
            allowInsecure
                ? "Base URL must use http:// or https:// without credentials, query, fragment, backslashes or dot-segments"
                : "Base URL must use https:// without credentials, query, fragment, backslashes or dot-segments",
        )
    }
    let parsed: URL
    try {
        parsed = new URL(value)
    } catch {
        // allow-silent: Invalid URLs throw ConfigurationError without echoing rejected input
        throw new ConfigurationError(field, "Base URL must be an absolute https:// URL")
    }
    const allowedProtocol = parsed.protocol === "https:" || (allowInsecure && parsed.protocol === "http:")
    if (
        !allowedProtocol ||
        parsed.username !== "" ||
        parsed.password !== "" ||
        parsed.search !== "" ||
        parsed.hash !== ""
    ) {
        throw new ConfigurationError(
            field,
            allowInsecure
                ? "Base URL must use http:// or https:// without credentials, query or fragment"
                : "Base URL must use https:// without credentials, query or fragment",
        )
    }
    return withoutEndSlashes(parsed.href)
}

function encodeUtf8Base64(text: string): string {
    const bytes = new TextEncoder().encode(text)
    let output = ""
    let index = 0
    for (; index + 2 < bytes.length; index += 3) {
        const chunk = (bytes[index]! << 16) | (bytes[index + 1]! << 8) | bytes[index + 2]!
        output +=
            base64Alphabet[(chunk >>> 18) & 63]! +
            base64Alphabet[(chunk >>> 12) & 63]! +
            base64Alphabet[(chunk >>> 6) & 63]! +
            base64Alphabet[chunk & 63]!
    }
    const remaining = bytes.length - index
    if (remaining === 1) {
        const b0 = bytes[index]!
        output += `${base64Alphabet[b0 >>> 2]!}${base64Alphabet[(b0 & 3) << 4]!}==`
    } else if (remaining === 2) {
        const b0 = bytes[index]!
        const b1 = bytes[index + 1]!
        output += `${base64Alphabet[b0 >>> 2]!}${base64Alphabet[((b0 & 3) << 4) | (b1 >>> 4)]!}${base64Alphabet[(b1 & 15) << 2]!}=`
    }
    return output
}

function createTimedSignal(
    timeoutMs: number,
    callerSignal: AbortSignal | undefined,
): { readonly signal: AbortSignal; readonly timedOut: () => boolean; readonly cleanup: () => void } {
    const timeoutTag = new DOMException(`Request timed out after ${timeoutMs} ms`, "TimeoutError")
    const hasNativeTimeout = typeof AbortSignal.timeout === "function"
    const hasNativeAny = typeof AbortSignal.any === "function"

    if (hasNativeTimeout && callerSignal === undefined) {
        const signal = AbortSignal.timeout(timeoutMs)
        return {
            signal,
            timedOut: () => signal.aborted,
            cleanup: () => undefined,
        }
    }
    if (hasNativeTimeout && hasNativeAny && callerSignal !== undefined) {
        const timeoutSignal = AbortSignal.timeout(timeoutMs)
        const combined = AbortSignal.any([callerSignal, timeoutSignal])
        return {
            signal: combined,
            timedOut: () => timeoutSignal.aborted && !callerSignal.aborted,
            cleanup: () => undefined,
        }
    }

    const controller = new AbortController()
    let didTimeout = false
    const timer = setTimeout(() => {
        didTimeout = true
        controller.abort(timeoutTag)
    }, timeoutMs)
    const onCallerAbort = () => controller.abort(callerSignal?.reason)
    if (callerSignal !== undefined) {
        if (callerSignal.aborted) onCallerAbort()
        else callerSignal.addEventListener("abort", onCallerAbort, { once: true })
    }
    return {
        signal: controller.signal,
        timedOut: () => didTimeout && !(callerSignal?.aborted ?? false),
        cleanup: () => {
            clearTimeout(timer)
            if (callerSignal !== undefined) callerSignal.removeEventListener("abort", onCallerAbort)
        },
    }
}

function collectResponseHeaders(headers: Headers): Readonly<Record<string, string>> {
    const result: Record<string, string> = {}
    headers.forEach((value, name) => {
        result[name.toLowerCase()] = value
    })
    return Object.freeze(result)
}

function parseNumericHeader(value: string | undefined): number | undefined {
    if (value === undefined || value.trim().length === 0) return undefined
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

function parseRetryAfterMs(headers: Readonly<Record<string, string>>, body: unknown): number | undefined {
    let delayMs: number | undefined
    const rawHeader = headers["retry-after"]
    if (rawHeader !== undefined) {
        const numeric = Number(rawHeader)
        if (Number.isFinite(numeric) && numeric >= 0) {
            delayMs = Math.ceil(numeric * 1_000)
        } else {
            const parsedDate = Date.parse(rawHeader)
            if (Number.isFinite(parsedDate)) delayMs = Math.max(0, parsedDate - Date.now())
        }
    }
    if (
        record(body) &&
        typeof body.retry_after === "number" &&
        Number.isFinite(body.retry_after) &&
        body.retry_after >= 0
    ) {
        const bodyMs = Math.ceil(body.retry_after * 1_000)
        delayMs = delayMs === undefined ? bodyMs : Math.max(delayMs, bodyMs)
    }
    return delayMs
}

function parseEdgeRateLimit(headers: Readonly<Record<string, string>>, body?: unknown): EdgeRateLimitInfo | undefined {
    const bucket = headers["x-ratelimit-bucket"]
    const limit = parseNumericHeader(headers["x-ratelimit-limit"])
    const remaining = parseNumericHeader(headers["x-ratelimit-remaining"])
    const resetAfterSeconds = parseNumericHeader(headers["x-ratelimit-reset-after"])
    const resetAfterMs = resetAfterSeconds === undefined ? undefined : Math.ceil(resetAfterSeconds * 1_000)
    const retryAfterMs = parseRetryAfterMs(headers, body)
    const globalHeader = headers["x-ratelimit-global"] === "true"
    const globalBody = record(body) && body.global === true
    const global = globalHeader || globalBody ? true : undefined
    if (
        bucket === undefined &&
        limit === undefined &&
        remaining === undefined &&
        resetAfterMs === undefined &&
        retryAfterMs === undefined &&
        global === undefined
    ) {
        return undefined
    }
    return Object.freeze({
        ...(bucket === undefined ? {} : { bucket }),
        ...(limit === undefined ? {} : { limit }),
        ...(remaining === undefined ? {} : { remaining }),
        ...(resetAfterMs === undefined ? {} : { resetAfterMs }),
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        ...(global === undefined ? {} : { global }),
    })
}

function extractProviderCode(body: unknown): string | undefined {
    if (!record(body)) return undefined
    if (typeof body.code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(body.code)) return body.code
    if (typeof body.code === "number" && Number.isSafeInteger(body.code)) return String(body.code)
    if (typeof body.error === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(body.error)) return body.error
    return undefined
}

type ReadBodyOutcome =
    | { readonly kind: "ok"; readonly bytes: Uint8Array }
    | { readonly kind: "empty" }
    | { readonly kind: "tooLarge" }
    | { readonly kind: "aborted" }

async function readBoundedEdgeBytes(
    response: Response,
    maxBytes: number,
    signal: AbortSignal,
): Promise<ReadBodyOutcome> {
    const declaredLength = response.headers.get("content-length")
    if (declaredLength !== null && /^\d+$/.test(declaredLength) && Number(declaredLength) > maxBytes) {
        try {
            void Promise.resolve(response.body?.cancel()).catch(() => {
                // allow-silent: Oversized response body is cancelled before reporting response_too_large
            })
        } catch {
            // allow-silent: Synchronous cancel throw on an oversized body does not block reporting response_too_large
        }
        return { kind: "tooLarge" }
    }
    if (response.body === null) return { kind: "empty" }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    let done = false
    let aborted = false
    let onAbort: (() => void) | undefined
    const abortRace = new Promise<{ readonly aborted: true }>((resolve) => {
        if (signal.aborted) {
            resolve({ aborted: true })
            return
        }
        onAbort = () => resolve({ aborted: true })
        signal.addEventListener("abort", onAbort, { once: true })
    })
    const cancelReader = () => {
        try {
            return Promise.resolve(reader.cancel()).catch(() => {
                // allow-silent: Unfinished response streams are cancelled cleanly on abort, timeout or size overshoot
            })
        } catch {
            // allow-silent: Synchronous stream cancellation error is ignored after abort, timeout or size overshoot
            return Promise.resolve()
        }
    }
    try {
        while (true) {
            if (signal.aborted) {
                aborted = true
                return { kind: "aborted" }
            }
            const raced = await Promise.race([
                reader.read().then(
                    (result) => ({ aborted: false as const, result }),
                    (error: unknown) => ({ aborted: false as const, error }),
                ),
                abortRace,
            ])
            if (raced.aborted) {
                aborted = true
                return { kind: "aborted" }
            }
            if ("error" in raced) throw raced.error
            const next = raced.result
            if (next.done) {
                done = true
                break
            }
            const chunk = next.value
            total += chunk.byteLength
            if (total > maxBytes) return { kind: "tooLarge" }
            chunks.push(chunk)
        }
    } finally {
        if (!done) {
            const cancelling = cancelReader()
            if (!aborted && !signal.aborted) {
                await Promise.race([cancelling, abortRace])
            }
        }
        if (onAbort !== undefined) signal.removeEventListener("abort", onAbort)
        try {
            reader.releaseLock()
        } catch {
            // allow-silent: Releasing a lock already freed by cancellation is a safe no-op
        }
    }
    if (total === 0) return { kind: "empty" }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
    }
    return { kind: "ok", bytes: merged }
}

function classifyNetworkFailure(
    timedOut: () => boolean,
    callerSignal: AbortSignal | undefined,
    timeoutMs: number,
): EdgeErrorResult {
    if (timedOut()) {
        return Object.freeze({
            ok: false,
            status: 0,
            code: "timeout",
            message: `Request timed out after ${timeoutMs} ms`,
        })
    }
    if (callerSignal?.aborted) {
        return Object.freeze({
            ok: false,
            status: 0,
            code: "aborted",
            message: "Request was aborted by the caller signal",
        })
    }
    return Object.freeze({
        ok: false,
        status: 0,
        code: "network",
        message: "Network request failed before receiving an HTTP response",
    })
}

function edgeError(
    status: number,
    code: EdgeErrorCode,
    message: string,
    extra?: {
        readonly retryAfterMs?: number | undefined
        readonly providerCode?: string | undefined
        readonly headers?: Readonly<Record<string, string>> | undefined
        readonly rateLimit?: EdgeRateLimitInfo | undefined
    },
): EdgeErrorResult {
    return Object.freeze({
        ok: false,
        status,
        code,
        message,
        ...(extra?.retryAfterMs === undefined ? {} : { retryAfterMs: extra.retryAfterMs }),
        ...(extra?.providerCode === undefined ? {} : { providerCode: extra.providerCode }),
        ...(extra?.headers === undefined ? {} : { headers: extra.headers }),
        ...(extra?.rateLimit === undefined ? {} : { rateLimit: extra.rateLimit }),
    })
}

async function cancelEdgeResponseBody(response: Response): Promise<void> {
    try {
        await response.body?.cancel()
    } catch {
        // allow-silent: Discarded response bodies never override structured edge outcomes
    }
}

// ---------------------------------------------------------------------------
// 1. Workers-safe Instance Discovery (discoverEdgeInstance)
// ---------------------------------------------------------------------------

function removeTrailingSlash(url: URL): string {
    if (!url.search && !url.hash) return url.href.endsWith("/") ? url.href.slice(0, -1) : url.href
    if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
        const trimmed = new URL(url.href)
        trimmed.pathname = trimmed.pathname.slice(0, -1)
        return trimmed.href
    }
    return url.href
}

function parseEndpointUrl(value: unknown, protocol: "http" | "ws", allowInsecure: boolean): string | undefined {
    if (typeof value !== "string" || !isSafeRawUrl(value, protocol === "ws")) return undefined
    try {
        const url = new URL(value)
        const secure = protocol === "http" ? "https:" : "wss:"
        const insecure = protocol === "http" ? "http:" : "ws:"
        if (
            (url.protocol !== secure && !(allowInsecure && url.protocol === insecure)) ||
            url.username !== "" ||
            url.password !== "" ||
            (protocol === "http" && url.search !== "") ||
            (value.includes("?") && url.search === "") ||
            url.hash !== ""
        ) {
            return undefined
        }
        return removeTrailingSlash(url)
    } catch {
        // allow-silent: Malformed advertised endpoint invalidates the discovery document
        return undefined
    }
}

function parseDomainMigration(value: unknown): InstanceDomainMigration | null {
    if (!record(value) || typeof value.enabled !== "boolean") return null
    const rollout = value.anonymous_rollout_basis_points
    return Object.freeze({
        enabled: value.enabled,
        anonymousRolloutBasisPoints:
            typeof rollout === "number" && Number.isSafeInteger(rollout) && rollout >= 0 && rollout <= 10_000
                ? rollout
                : null,
        standaloneForwarding: typeof value.standalone_forwarding === "boolean" ? value.standalone_forwarding : null,
        ...(typeof value.passkey_legacy_rp_id === "string" ? { passkeyLegacyRpId: value.passkey_legacy_rp_id } : {}),
    })
}

function parseDiscoveryLimits(value: unknown): InstanceLimits | null | undefined {
    if (value === undefined) return null
    if (
        !record(value) ||
        typeof value.version !== "number" ||
        !Number.isSafeInteger(value.version) ||
        value.version < 0 ||
        !isDenseArrayOf(value.traitDefinitions, isString) ||
        !Array.isArray(value.rules) ||
        typeof value.defaultsHash !== "string"
    ) {
        return undefined
    }
    const rules: InstanceLimitRule[] = []
    for (const item of value.rules as readonly unknown[]) {
        if (!record(item) || typeof item.id !== "string" || !record(item.overrides)) return undefined
        let filters: InstanceLimitFilters | undefined
        if (item.filters !== undefined) {
            if (!record(item.filters)) return undefined
            const rawTraits = item.filters.traits
            const rawGuildFeatures = item.filters.guildFeatures
            if (
                (rawTraits !== undefined && !isDenseArrayOf(rawTraits, isString)) ||
                (rawGuildFeatures !== undefined && !isDenseArrayOf(rawGuildFeatures, isString))
            ) {
                return undefined
            }
            filters = Object.freeze({
                ...(rawTraits === undefined ? {} : { traits: Object.freeze([...rawTraits]) }),
                ...(rawGuildFeatures === undefined ? {} : { guildFeatures: Object.freeze([...rawGuildFeatures]) }),
            })
        }
        const overrides: Record<string, number> = {}
        for (const [key, limitValue] of Object.entries(item.overrides)) {
            if (typeof limitValue !== "number" || !Number.isFinite(limitValue)) return undefined
            overrides[key] = limitValue
        }
        rules.push(
            Object.freeze({
                id: item.id,
                ...(filters === undefined ? {} : { filters }),
                overrides: Object.freeze(overrides),
            }),
        )
    }
    return Object.freeze({
        version: value.version,
        traitDefinitions: Object.freeze([...value.traitDefinitions]),
        rules: Object.freeze(rules),
        defaultsHash: value.defaultsHash,
    })
}

function parseOptionalEndpoints(raw: Record<string, unknown>, allowInsecure: boolean): Partial<InstanceEndpoints> {
    const optional: Record<string, string> = {}
    const pairs = [
        ["api", "api"],
        ["api_client", "apiClient"],
        ["api_transport", "apiTransport"],
        ["upload_relay", "uploadRelay"],
        ["marketing", "marketing"],
        ["docs", "docs"],
        ["admin", "admin"],
        ["gift", "gift"],
    ] as const
    for (const [wire, field] of pairs) {
        const parsed = parseEndpointUrl(raw[wire], "http", allowInsecure)
        if (parsed !== undefined) optional[field] = parsed
    }
    return optional as Partial<InstanceEndpoints>
}

function decodeDiscoveryDocument(value: unknown, allowInsecure: boolean): EdgeDiscoveredInstance | undefined {
    if (!record(value) || !record(value.endpoints)) return undefined
    const apiCodeVersion = value.api_code_version
    if (typeof apiCodeVersion !== "number" || !Number.isSafeInteger(apiCodeVersion) || apiCodeVersion < 0) {
        return undefined
    }
    const rawVersion = value.version
    if (rawVersion !== undefined && typeof rawVersion !== "string") return undefined
    const apiPublic = parseEndpointUrl(value.endpoints.api_public, "http", allowInsecure)
    const gateway = parseEndpointUrl(value.endpoints.gateway, "ws", allowInsecure)
    const media = parseEndpointUrl(value.endpoints.media, "http", allowInsecure)
    const staticCdn = parseEndpointUrl(value.endpoints.static_cdn, "http", allowInsecure)
    const webapp = parseEndpointUrl(value.endpoints.webapp, "http", allowInsecure)
    const invite = parseEndpointUrl(value.endpoints.invite, "http", allowInsecure)
    if (
        !apiPublic ||
        !gateway ||
        !media ||
        !staticCdn ||
        !webapp ||
        !invite ||
        !record(value.features) ||
        typeof value.features.presigned_attachment_uploads !== "boolean"
    ) {
        return undefined
    }
    if (value.features.discovery_enabled !== undefined && typeof value.features.discovery_enabled !== "boolean") {
        return undefined
    }
    if (
        value.features.proxy_attachments_through_api !== undefined &&
        typeof value.features.proxy_attachments_through_api !== "boolean"
    ) {
        return undefined
    }
    if (
        value.features.discovery_applications_paused !== undefined &&
        typeof value.features.discovery_applications_paused !== "boolean"
    )
        return undefined
    const limits = parseDiscoveryLimits(value.limits)
    if (limits === undefined) return undefined
    const endpoints: InstanceEndpoints = Object.freeze({
        apiPublic,
        gateway,
        media,
        staticCdn,
        webapp,
        invite,
        ...parseOptionalEndpoints(value.endpoints, allowInsecure),
    })
    return Object.freeze({
        apiCodeVersion,
        version: rawVersion ?? null,
        endpoints,
        presignedAttachmentUploads: value.features.presigned_attachment_uploads,
        proxyAttachmentsThroughApi: value.features.proxy_attachments_through_api ?? false,
        discoveryEnabled: value.features.discovery_enabled ?? true,
        discoveryApplicationsPaused: value.features.discovery_applications_paused === true,
        ...(typeof value.features.soundboard === "boolean" ? { soundboard: value.features.soundboard } : {}),
        ...(typeof value.features.fluxer_voice === "boolean" ? { fluxerVoice: value.features.fluxer_voice } : {}),
        assets: createInstanceAssets(media, staticCdn),
        links: createInstanceLinks(webapp),
        domainMigration: parseDomainMigration(value.domain_migration),
        limits,
        ...parseOptionalDiscoveryFields(value),
    })
}

function resolveAllowedRedirectTarget(
    location: string,
    previousUrl: string,
    allowInsecure: boolean,
    allowedOrigins: ReadonlySet<string> | undefined,
): string | undefined {
    if (!isSafeRawUrl(location, false)) return undefined
    try {
        const next = new URL(location, previousUrl)
        if (previousUrl.startsWith("https://") && next.protocol !== "https:") return undefined
        const protocolOk = next.protocol === "https:" || (allowInsecure && next.protocol === "http:")
        if (!protocolOk || next.pathname !== discoveryPath || next.username !== "" || next.password !== "") {
            return undefined
        }
        if (next.search !== "" || next.hash !== "") return undefined
        if (allowedOrigins !== undefined && !allowedOrigins.has(next.origin)) return undefined
        return next.href
    } catch {
        // allow-silent: Invalid redirect Location headers are rejected as redirect_blocked
        return undefined
    }
}

interface ValidatedDiscoveryConfig {
    readonly allowInsecure: boolean
    readonly maxRedirects: number
    readonly timeoutMs: number
    readonly signal: AbortSignal | undefined
    readonly http: HttpTransport
    readonly initialUrl: string
    readonly allowedOrigins: ReadonlySet<string> | undefined
}

function parseDiscoveryBootstrapOrigin(
    origin: unknown,
    allowInsecure: boolean,
): { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly error: EdgeErrorResult } {
    if (typeof origin !== "string" || !isSafeRawUrl(origin, false)) {
        return {
            ok: false,
            error: edgeError(
                0,
                "invalid_input",
                "Discovery origin must be an origin URL without path, query, fragment or credentials",
            ),
        }
    }
    let bootstrapUrl: URL
    try {
        bootstrapUrl = new URL(origin)
    } catch {
        // allow-silent: Invalid origin URL returns structured invalid_input result
        return {
            ok: false,
            error: edgeError(0, "invalid_input", "Discovery origin must be an absolute https:// origin URL"),
        }
    }
    const protocolAllowed = bootstrapUrl.protocol === "https:" || (allowInsecure && bootstrapUrl.protocol === "http:")
    if (
        !protocolAllowed ||
        bootstrapUrl.pathname !== "/" ||
        bootstrapUrl.username !== "" ||
        bootstrapUrl.password !== "" ||
        bootstrapUrl.search !== "" ||
        bootstrapUrl.hash !== ""
    ) {
        return {
            ok: false,
            error: edgeError(
                0,
                "invalid_input",
                "Discovery origin must be an origin URL without path, query, fragment or credentials",
            ),
        }
    }
    return { ok: true, url: bootstrapUrl }
}

function validateDiscoveryConfig(
    origin: string,
    options: EdgeDiscoverOptions | undefined,
):
    | { readonly ok: true; readonly config: ValidatedDiscoveryConfig }
    | { readonly ok: false; readonly error: EdgeErrorResult } {
    if (options !== undefined && !isPlainObject(options)) {
        return { ok: false, error: edgeError(0, "invalid_input", "Discovery options must be an object") }
    }
    const allowInsecure = options?.allowInsecure ?? false
    if (typeof allowInsecure !== "boolean") {
        return {
            ok: false,
            error: edgeError(0, "invalid_input", "The discovery option allowInsecure must be a boolean"),
        }
    }
    const maxRedirects = options?.maxRedirects ?? 3
    if (
        typeof maxRedirects !== "number" ||
        !Number.isSafeInteger(maxRedirects) ||
        maxRedirects < 0 ||
        maxRedirects > maxDiscoveryRedirectsLimit
    ) {
        return {
            ok: false,
            error: edgeError(
                0,
                "invalid_input",
                `The discovery option maxRedirects must be an integer from 0 through ${maxDiscoveryRedirectsLimit}`,
            ),
        }
    }
    let timeoutMs: number
    let signal: AbortSignal | undefined
    let http: HttpTransport
    try {
        timeoutMs = validateTimeoutMs(options?.timeoutMs, defaultDiscoveryTimeoutMs)
        signal = validateEdgeSignal(options?.signal)
        http = resolveEdgeTransport(options?.fetch, options?.userAgent)
    } catch (error) {
        return {
            ok: false,
            error: edgeError(0, "invalid_input", error instanceof Error ? error.message : "Invalid discovery options"),
        }
    }
    const bootstrapResult = parseDiscoveryBootstrapOrigin(origin, allowInsecure)
    if (!bootstrapResult.ok) return bootstrapResult
    const allowedOriginsResult = parseAllowedRedirectOrigins(options?.allowedRedirectOrigins)
    if (!allowedOriginsResult.ok) return allowedOriginsResult
    return {
        ok: true,
        config: {
            allowInsecure,
            maxRedirects,
            timeoutMs,
            signal,
            http,
            initialUrl: `${removeTrailingSlash(bootstrapResult.url)}${discoveryPath}`,
            allowedOrigins: allowedOriginsResult.origins,
        },
    }
}

function parseAllowedRedirectOrigins(
    raw: readonly string[] | undefined,
):
    | { readonly ok: true; readonly origins: ReadonlySet<string> | undefined }
    | { readonly ok: false; readonly error: EdgeErrorResult } {
    if (raw === undefined) return { ok: true, origins: undefined }
    if (!Array.isArray(raw)) {
        return {
            ok: false,
            error: edgeError(0, "invalid_input", "The discovery option allowedRedirectOrigins must be an array"),
        }
    }
    const origins = new Set<string>()
    for (let index = 0; index < raw.length; index += 1) {
        if (!Object.hasOwn(raw, index)) {
            return {
                ok: false,
                error: edgeError(0, "invalid_input", "Each allowedRedirectOrigins entry must be an origin URL string"),
            }
        }
        const entry = raw[index]
        if (typeof entry !== "string") {
            return {
                ok: false,
                error: edgeError(0, "invalid_input", "Each allowedRedirectOrigins entry must be an origin URL string"),
            }
        }
        if (!isSafeRawUrl(entry, false)) {
            return {
                ok: false,
                error: edgeError(
                    0,
                    "invalid_input",
                    "Each allowedRedirectOrigins entry must be an http:// or https:// origin without path, query, fragment or credentials",
                ),
            }
        }
        try {
            const parsed = new URL(entry)
            if (
                (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
                parsed.pathname !== "/" ||
                parsed.username !== "" ||
                parsed.password !== "" ||
                parsed.search !== "" ||
                parsed.hash !== ""
            ) {
                return {
                    ok: false,
                    error: edgeError(
                        0,
                        "invalid_input",
                        "Each allowedRedirectOrigins entry must be an http:// or https:// origin without path, query, fragment or credentials",
                    ),
                }
            }
            origins.add(parsed.origin)
        } catch {
            // allow-silent: Malformed allowlist origin returns structured invalid_input result
            return {
                ok: false,
                error: edgeError(0, "invalid_input", "Each allowedRedirectOrigins entry must be a valid origin URL"),
            }
        }
    }
    return { ok: true, origins }
}

/**
 * Discover a Fluxer instance's service endpoints from `/.well-known/fluxer` using Web-standard Fetch with manual
 * redirect verification, optional redirect origin allowlisting and an explicit AbortSignal timeout.
 * Creates no shared cross-request I/O promises so it is safe inside Cloudflare Workers, Convex and edge SSR handlers
 *
 * @category Edge
 */
export async function discoverEdgeInstance(
    origin: string = hostedOrigin,
    options?: EdgeDiscoverOptions,
): Promise<EdgeResult<EdgeDiscoveredInstance>> {
    const validated = validateDiscoveryConfig(origin, options)
    if (!validated.ok) return validated.error
    const {
        allowInsecure,
        maxRedirects,
        timeoutMs,
        signal: callerSignal,
        http,
        initialUrl,
        allowedOrigins,
    } = validated.config
    const { signal, timedOut, cleanup } = createTimedSignal(timeoutMs, callerSignal)
    let target = initialUrl
    try {
        for (let hop = 0; ; hop += 1) {
            let response: Response
            try {
                response = await http(target, { method: "GET", redirect: "manual", signal })
            } catch {
                // allow-silent: Network, timeout and abort errors are mapped to structured EdgeErrorResult below
                return classifyNetworkFailure(timedOut, options?.signal, timeoutMs)
            }
            const headers = collectResponseHeaders(response.headers)
            if (response.type === "opaqueredirect") {
                await cancelEdgeResponseBody(response)
                return edgeError(
                    0,
                    "redirect_blocked",
                    "Discovery received an opaque redirect that cannot be verified",
                    { headers },
                )
            }
            if ([301, 302, 303, 307, 308].includes(response.status)) {
                await cancelEdgeResponseBody(response)
                if (hop >= maxRedirects) {
                    return edgeError(
                        response.status,
                        "redirect_blocked",
                        `Discovery exceeded the limit of ${maxRedirects} redirects`,
                        { headers },
                    )
                }
                const location = response.headers.get("location")
                const next =
                    location === null
                        ? undefined
                        : resolveAllowedRedirectTarget(location, target, allowInsecure, allowedOrigins)
                if (next === undefined) {
                    return edgeError(
                        response.status,
                        "redirect_blocked",
                        "Discovery redirect location is missing, disallowed or changes the well-known path",
                        { headers },
                    )
                }
                target = next
                continue
            }

            if (!response.ok && response.status !== 429) {
                await cancelEdgeResponseBody(response)
                const rateLimit = parseEdgeRateLimit(headers)
                return edgeError(response.status, "http_error", `Discovery failed with HTTP ${response.status}`, {
                    headers,
                    rateLimit,
                })
            }

            let bodyOutcome: ReadBodyOutcome
            try {
                bodyOutcome = await readBoundedEdgeBytes(response, defaultMaxDiscoveryBytes, signal)
            } catch {
                // allow-silent: Mid-stream transport failure maps to network/timeout/aborted EdgeErrorResult
                return classifyNetworkFailure(timedOut, options?.signal, timeoutMs)
            }
            if (bodyOutcome.kind === "aborted") return classifyNetworkFailure(timedOut, options?.signal, timeoutMs)
            if (bodyOutcome.kind === "tooLarge") {
                return edgeError(
                    response.status,
                    "response_too_large",
                    `Discovery document exceeded ${defaultMaxDiscoveryBytes} bytes`,
                    { headers },
                )
            }
            return finalizeDiscoveryResponse(response.status, headers, bodyOutcome, allowInsecure)
        }
    } finally {
        cleanup()
    }
}

function finalizeDiscoveryResponse(
    status: number,
    headers: Readonly<Record<string, string>>,
    bodyOutcome: Extract<ReadBodyOutcome, { readonly kind: "ok" | "empty" }>,
    allowInsecure: boolean,
): EdgeResult<EdgeDiscoveredInstance> {
    let parsedJson: unknown
    if (bodyOutcome.kind === "ok") {
        try {
            parsedJson = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bodyOutcome.bytes)) as unknown
        } catch {
            // allow-silent: Non-JSON discovery payload becomes invalid_response below
            parsedJson = undefined
        }
    }
    const rateLimit = parseEdgeRateLimit(headers, parsedJson)
    if (status === 429) {
        return edgeError(429, "rate_limit", "Discovery request was rate-limited by Fluxer", {
            retryAfterMs: rateLimit?.retryAfterMs,
            headers,
            rateLimit,
        })
    }
    const discovered = decodeDiscoveryDocument(parsedJson, allowInsecure)
    if (discovered === undefined) {
        return edgeError(
            status,
            "invalid_response",
            "Discovery response is not valid JSON or lacks required Fluxer endpoints",
            { headers, rateLimit },
        )
    }
    return Object.freeze({
        ok: true,
        status,
        data: discovered,
        headers,
        ...(rateLimit === undefined ? {} : { rateLimit }),
    })
}

// ---------------------------------------------------------------------------
// 2. Lightweight Fetch-only REST client (createEdgeRestClient)
// ---------------------------------------------------------------------------

function normalizeRelativeApiPath(rawPath: string): string | undefined {
    if (typeof rawPath !== "string" || rawPath.length < 2 || rawPath.length > 2_048) return undefined
    if (!rawPath.startsWith("/") || rawPath.startsWith("//") || rawPath.includes("\\") || rawPath.includes("#"))
        return undefined
    // oxlint-disable-next-line no-control-regex -- rejects ASCII control characters and spaces in URL paths
    if (/[\u0000-\u0020\u007f]/.test(rawPath)) return undefined
    const queryIndex = rawPath.indexOf("?")
    const pathname = queryIndex === -1 ? rawPath : rawPath.slice(0, queryIndex)
    const rawQuery = queryIndex === -1 ? undefined : rawPath.slice(queryIndex + 1)
    if (pathname.length < 2) return undefined
    if (!/^[A-Za-z0-9\-._~!$&'()*+,;=:@%/]+$/.test(pathname) || /%(?![0-9A-Fa-f]{2})/.test(pathname)) return undefined
    if (/%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(pathname) || /%25(?:2e|2f|5c)/i.test(pathname)) return undefined
    if (rawQuery !== undefined && /%(?![0-9A-Fa-f]{2})/.test(rawQuery)) return undefined
    const segments = pathname
        .slice(1)
        .split("/")
        .map((segment) =>
            segment.replace(/%([0-9A-Fa-f]{2})/g, (encoded, hex: string) => {
                const character = String.fromCharCode(parseInt(hex, 16))
                return /^[A-Za-z0-9\-._~]$/.test(character) ? character : encoded
            }),
        )
    if (
        segments.some((segment) => segment === "" || segment === "." || segment === ".." || /%(?:2f|5c)/i.test(segment))
    )
        return undefined
    // Match the case-sensitive route checks in internal/rest/request.ts after decoding unreserved characters
    if (segments[0] === "v1" || (segments[0] === "webhooks" && segments.length > 2)) return undefined
    return rawPath
}

const queryValueMessage = "Query parameter values must be strings, finite numbers, booleans or arrays of them"

function appendEdgeQueryValue(params: URLSearchParams, key: string, value: unknown): string | undefined {
    if (typeof value === "number") {
        if (!Number.isFinite(value)) return "Query parameter numbers must be finite"
        params.append(key, String(value))
        return undefined
    }
    if (typeof value === "string" || typeof value === "boolean") {
        params.append(key, String(value))
        return undefined
    }
    return queryValueMessage
}

function encodeEdgeQuery(
    query: EdgeRestRequestOptions["query"],
): { readonly ok: true; readonly search: string } | { readonly ok: false; readonly message: string } {
    if (query === undefined) return { ok: true, search: "" }
    if (!record(query)) return { ok: false, message: "Request query must be a plain object" }
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue
        if (Array.isArray(value)) {
            for (let index = 0; index < value.length; index += 1) {
                if (!Object.hasOwn(value, index)) return { ok: false, message: queryValueMessage }
                const failure = appendEdgeQueryValue(params, key, value[index])
                if (failure !== undefined) return { ok: false, message: failure }
            }
        } else {
            const failure = appendEdgeQueryValue(params, key, value)
            if (failure !== undefined) return { ok: false, message: failure }
        }
    }
    const encoded = params.toString()
    if (encoded.length > 8_192) return { ok: false, message: "Encoded query string must not exceed 8,192 characters" }
    return { ok: true, search: encoded }
}

function sanitizeEdgeHeaders(
    rawHeaders: Readonly<Record<string, string>> | undefined,
    hasBody: boolean,
): { readonly ok: true; readonly headers: Record<string, string> } | { readonly ok: false; readonly message: string } {
    const out: Record<string, string> = {}
    if (rawHeaders === undefined) return { ok: true, headers: out }
    if (!record(rawHeaders)) return { ok: false, message: "Request headers must be a plain object of strings" }
    const seen = new Set<string>()
    for (const [name, value] of Object.entries(rawHeaders)) {
        if (!headerNamePattern.test(name))
            return { ok: false, message: "Request header names must be valid HTTP tokens" }
        const lower = name.toLowerCase()
        if (seen.has(lower))
            return { ok: false, message: "Request headers must not duplicate names with different casing" }
        seen.add(lower)
        if (forbiddenEdgeHeaders.has(lower) || (hasBody && lower === "content-type")) {
            return { ok: false, message: `Reserved header ${JSON.stringify(name)} cannot be overridden` }
        }
        if (typeof value !== "string" || httpHeaderUnsafeValuePattern.test(value)) {
            return { ok: false, message: "Request header values must be ByteString strings without control characters" }
        }
        Object.defineProperty(out, lower, {
            value,
            enumerable: true,
            writable: true,
            configurable: true,
        })
    }
    return { ok: true, headers: out }
}

function buildEdgeHttpError(
    status: number,
    headers: Readonly<Record<string, string>>,
    errorBody?: unknown,
): EdgeErrorResult {
    const rateLimit = parseEdgeRateLimit(headers, errorBody)
    const providerCode = extractProviderCode(errorBody)
    if (status === 429) {
        return edgeError(429, "rate_limit", "Fluxer rate-limited this request", {
            retryAfterMs: rateLimit?.retryAfterMs,
            providerCode,
            headers,
            rateLimit,
        })
    }
    return edgeError(
        status,
        "http_error",
        providerCode === undefined
            ? `Fluxer rejected the request with HTTP ${status}`
            : `Fluxer rejected the request with HTTP ${status} (${providerCode})`,
        { providerCode, headers, rateLimit },
    )
}

async function executeEdgeHttp<T>(input: {
    readonly http: HttpTransport
    readonly url: string
    readonly init: RequestInit
    readonly timeoutMs: number
    readonly maxBytes: number
    readonly callerSignal: AbortSignal | undefined
    readonly decode: (
        response: Response,
        bytes: Uint8Array | undefined,
        headers: Readonly<Record<string, string>>,
    ) => { readonly ok: true; readonly data: T } | { readonly ok: false; readonly message: string }
}): Promise<EdgeResult<T>> {
    const { signal, timedOut, cleanup } = createTimedSignal(input.timeoutMs, input.callerSignal)
    try {
        let response: Response
        try {
            response = await input.http(input.url, { ...input.init, redirect: "manual", signal })
        } catch {
            // allow-silent: Transport, timeout and abort errors return structured EdgeErrorResult
            return classifyNetworkFailure(timedOut, input.callerSignal, input.timeoutMs)
        }
        const headers = collectResponseHeaders(response.headers)
        const isOpaqueRedirect = response.type === "opaqueredirect"
        if (isOpaqueRedirect || [301, 302, 303, 307, 308].includes(response.status)) {
            await cancelEdgeResponseBody(response)
            return edgeError(
                isOpaqueRedirect ? 0 : response.status,
                "redirect_blocked",
                "Redirects are not followed on this endpoint",
                { headers },
            )
        }
        if (response.status === 204 || response.status === 205 || (input.init.method === "HEAD" && response.ok)) {
            await cancelEdgeResponseBody(response)
            const rateLimit = parseEdgeRateLimit(headers)
            const decoded = input.decode(response, undefined, headers)
            if (!decoded.ok) {
                return edgeError(response.status, "invalid_response", decoded.message, { headers, rateLimit })
            }
            return Object.freeze({
                ok: true,
                status: response.status,
                data: decoded.data,
                headers,
                ...(rateLimit === undefined ? {} : { rateLimit }),
            })
        }
        if (input.init.method === "HEAD" || response.status === 304) {
            await cancelEdgeResponseBody(response)
            return buildEdgeHttpError(response.status, headers)
        }

        let bodyOutcome: ReadBodyOutcome
        try {
            bodyOutcome = await readBoundedEdgeBytes(response, input.maxBytes, signal)
        } catch {
            // allow-silent: Stream read failure returns structured network/timeout/aborted EdgeErrorResult
            return classifyNetworkFailure(timedOut, input.callerSignal, input.timeoutMs)
        }
        if (bodyOutcome.kind === "aborted") return classifyNetworkFailure(timedOut, input.callerSignal, input.timeoutMs)
        if (bodyOutcome.kind === "tooLarge") {
            return edgeError(response.status, "response_too_large", `Response body exceeded ${input.maxBytes} bytes`, {
                headers,
            })
        }

        const bytes = bodyOutcome.kind === "ok" ? bodyOutcome.bytes : new Uint8Array(0)
        if (!response.ok) {
            let errorBody: unknown
            if (bytes.byteLength > 0) {
                try {
                    errorBody = JSON.parse(new TextDecoder("utf-8", { fatal: false }).decode(bytes)) as unknown
                } catch {
                    // allow-silent: Non-JSON error bodies still return structured HTTP error status
                    errorBody = undefined
                }
            }
            return buildEdgeHttpError(response.status, headers, errorBody)
        }

        const rateLimit = parseEdgeRateLimit(headers)
        const decoded = input.decode(response, bytes, headers)
        if (!decoded.ok) {
            return edgeError(response.status, "invalid_response", decoded.message, { headers, rateLimit })
        }
        return Object.freeze({
            ok: true,
            status: response.status,
            data: decoded.data,
            headers,
            ...(rateLimit === undefined ? {} : { rateLimit }),
        })
    } finally {
        cleanup()
    }
}

function decodeAutoResponseBody<T>(
    response: Response,
    bytes: Uint8Array | undefined,
    responseType: EdgeRestResponseType = "auto",
): { readonly ok: true; readonly data: T } | { readonly ok: false; readonly message: string } {
    if (bytes === undefined) return { ok: true, data: undefined as T }
    if (bytes.byteLength === 0) {
        if (responseType === "json") return { ok: false, message: "Expected a JSON response body" }
        if (responseType === "text") return { ok: true, data: "" as T }
        return { ok: true, data: undefined as T }
    }
    let textValue: string
    try {
        textValue = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    } catch {
        // allow-silent: Invalid UTF-8 response becomes invalid_response
        return { ok: false, message: "Response body contained invalid UTF-8 bytes" }
    }
    if (responseType === "text") return { ok: true, data: textValue as T }
    if (responseType === "json") {
        try {
            return { ok: true, data: JSON.parse(textValue) as T }
        } catch {
            // allow-silent: Malformed JSON response becomes invalid_response
            return { ok: false, message: "Response body was not valid JSON" }
        }
    }
    const mediaType = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase()
    if (mediaType === "application/json" || mediaType.endsWith("+json")) {
        try {
            return { ok: true, data: JSON.parse(textValue) as T }
        } catch {
            // allow-silent: Malformed JSON response becomes invalid_response
            return { ok: false, message: "Response body was not valid JSON" }
        }
    }
    if (mediaType.startsWith("text/")) return { ok: true, data: textValue as T }
    if (mediaType === "") {
        try {
            return { ok: true, data: JSON.parse(textValue) as T }
        } catch {
            // allow-silent: Untyped non-JSON responses fall back to UTF-8 text
            return { ok: true, data: textValue as T }
        }
    }
    return { ok: false, message: `Unsupported response content type ${mediaType}` }
}

function serializeRestBody(
    method: EdgeHttpMethod,
    rawBody: unknown,
): { readonly ok: true; readonly json: string | undefined } | { readonly ok: false; readonly error: EdgeErrorResult } {
    if (rawBody === undefined) return { ok: true, json: undefined }
    if (method === "GET" || method === "HEAD") {
        return { ok: false, error: edgeError(0, "invalid_input", `${method} requests cannot include a body`) }
    }
    let serialized: string | undefined
    try {
        serialized = JSON.stringify(rawBody)
    } catch {
        // allow-silent: Unserializable JSON body returns structured invalid_input result
        serialized = undefined
    }
    return serialized === undefined
        ? { ok: false, error: edgeError(0, "invalid_input", "Request body must be JSON-serializable") }
        : { ok: true, json: serialized }
}

function attachRestAuthHeader(
    headers: Record<string, string>,
    defaults: { readonly token: string | undefined; readonly authScheme: "Bot" | "Bearer" },
    requestOptions: EdgeRestRequestOptions | undefined,
): EdgeErrorResult | undefined {
    if (requestOptions?.auth === false) return undefined
    const token = requestOptions?.token ?? defaults.token
    const scheme = requestOptions?.authScheme ?? defaults.authScheme
    if (scheme !== "Bot" && scheme !== "Bearer") {
        return edgeError(0, "invalid_input", 'Request authScheme must be "Bot" or "Bearer"')
    }
    if (token === undefined) return undefined
    if (typeof token !== "string" || !restTokenPattern.test(token)) {
        return edgeError(0, "invalid_input", "Authorization token must be printable ASCII characters without spaces")
    }
    headers.authorization = `${scheme} ${token}`
    return undefined
}

/**
 * Create a lightweight Fetch-only Fluxer REST client with Bearer or Bot authorization, User-Agent injection,
 * AbortSignal timeout enforcement, rate-limit header parsing and structured EdgeResult outcomes
 *
 * @category Edge
 */
export function createEdgeRestClient(options: EdgeRestClientOptions = {}): EdgeRestClient {
    if (!isPlainObject(options)) throw new ConfigurationError("configuration", "Edge REST options must be an object")
    const authScheme = options.authScheme ?? "Bot"
    if (authScheme !== "Bot" && authScheme !== "Bearer") {
        throw new ConfigurationError("configuration", 'Edge REST authScheme must be "Bot" or "Bearer"')
    }
    if (options.token !== undefined && (typeof options.token !== "string" || !restTokenPattern.test(options.token))) {
        throw new ConfigurationError("token", "Edge REST token must be printable ASCII characters without spaces")
    }
    const defaultTimeout = validateTimeoutMs(options.timeoutMs, defaultRequestTimeoutMs)
    const maxResponseBytes = options.maxResponseBytes ?? defaultMaxRestBytes
    if (typeof maxResponseBytes !== "number" || !Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1) {
        throw new ConfigurationError("maxBytes", "Edge REST maxResponseBytes must be a positive safe integer")
    }
    const defaultResponseType = options.responseType ?? "auto"
    if (defaultResponseType !== "auto" && defaultResponseType !== "json" && defaultResponseType !== "text") {
        throw new ConfigurationError("configuration", 'Edge REST responseType must be "auto", "json" or "text"')
    }
    if (options.allowInsecure !== undefined && typeof options.allowInsecure !== "boolean") {
        throw new ConfigurationError("configuration", "Edge REST allowInsecure must be a boolean")
    }
    if (options.instance !== undefined && !isPlainObject(options.instance)) {
        throw new ConfigurationError("instance", "The edge option instance must be an object")
    }
    const rawApiBase: unknown =
        options.apiBaseUrl !== undefined
            ? options.apiBaseUrl
            : options.instance !== undefined
              ? `${withoutEndSlashes(readInstanceEndpoint(options.instance, "apiPublic"))}/v1`
              : hostedApiBase
    const allowInsecure = options.allowInsecure === true
    const apiBaseUrl = validateBaseUrl(rawApiBase, "instance", allowInsecure)
    const parsedBaseUrl = new URL(apiBaseUrl)
    const basePathPrefix = parsedBaseUrl.pathname.endsWith("/") ? parsedBaseUrl.pathname : `${parsedBaseUrl.pathname}/`
    const http = resolveEdgeTransport(options.fetch, options.userAgent)

    return Object.freeze({
        apiBaseUrl,
        async request<T = unknown>(
            method: EdgeHttpMethod,
            path: string,
            requestOptions?: EdgeRestRequestOptions,
        ): Promise<EdgeResult<T>> {
            if (!["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].includes(method)) {
                return edgeError(0, "invalid_input", "HTTP method must be GET, POST, PUT, PATCH, DELETE or HEAD")
            }
            const safePath = normalizeRelativeApiPath(path)
            if (safePath === undefined) {
                return edgeError(
                    0,
                    "invalid_input",
                    "API paths must start with one slash after /v1 and contain no webhook credentials, traversal segments, fragments or control characters",
                )
            }
            const validatedOptions = validateEdgeRequestOptions(requestOptions, defaultTimeout)
            if (!validatedOptions.ok) return validatedOptions.error
            const { timeoutMs, signal: callerSignal } = validatedOptions
            const responseType = requestOptions?.responseType ?? defaultResponseType
            if (responseType !== "auto" && responseType !== "json" && responseType !== "text") {
                return edgeError(0, "invalid_input", 'Request responseType must be "auto", "json" or "text"')
            }
            const encodedQuery = encodeEdgeQuery(requestOptions?.query)
            if (!encodedQuery.ok) return edgeError(0, "invalid_input", encodedQuery.message)

            const bodyResult = serializeRestBody(method, requestOptions?.body)
            if (!bodyResult.ok) return bodyResult.error

            const headerResult = sanitizeEdgeHeaders(requestOptions?.headers, requestOptions?.body !== undefined)
            if (!headerResult.ok) return edgeError(0, "invalid_input", headerResult.message)
            const headers = headerResult.headers
            const authFailure = attachRestAuthHeader(headers, { token: options.token, authScheme }, requestOptions)
            if (authFailure !== undefined) return authFailure
            if (bodyResult.json !== undefined) headers["content-type"] = "application/json"

            const separator = safePath.endsWith("?") || safePath.endsWith("&") ? "" : safePath.includes("?") ? "&" : "?"
            const targetUrl =
                encodedQuery.search.length === 0
                    ? `${apiBaseUrl}${safePath}`
                    : `${apiBaseUrl}${safePath}${separator}${encodedQuery.search}`
            let parsedTarget: URL
            try {
                parsedTarget = new URL(targetUrl)
            } catch {
                // allow-silent: Malformed resolved request URL returns structured invalid_input result
                return edgeError(0, "invalid_input", "Request path produced an invalid target URL")
            }
            if (parsedTarget.origin !== parsedBaseUrl.origin || !parsedTarget.pathname.startsWith(basePathPrefix)) {
                return edgeError(0, "invalid_input", "Request path must remain within the configured API base URL")
            }

            return executeEdgeHttp<T>({
                http,
                url: targetUrl,
                init: {
                    method,
                    headers,
                    ...(bodyResult.json === undefined ? {} : { body: bodyResult.json }),
                },
                timeoutMs,
                maxBytes: maxResponseBytes,
                callerSignal,
                decode: (response, bytes) => decodeAutoResponseBody<T>(response, bytes, responseType),
            })
        },
    })
}

// ---------------------------------------------------------------------------
// 3. Stateless Fetch-only OAuth Client (createEdgeOAuthClient)
// ---------------------------------------------------------------------------

function normalizeOAuthRedirectUri(
    value: unknown,
): { readonly authorize: string; readonly exchange: string } | undefined {
    if (typeof value !== "string" || value.length === 0 || !value.isWellFormed()) return undefined
    // oxlint-disable-next-line no-control-regex -- matches Fluxer's OAuth string normalization
    const authorize = value.replace(/[\u000c\u202e]/g, "").trim()
    if (authorize.length === 0 || authorize.length > 256) return undefined
    try {
        const parsed = new URL(authorize)
        const host = parsed.hostname
        const loopback = host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost")
        const ipHost =
            /^\d+\.\d+\.\d+\.\d+$/.test(host) || (host.startsWith("[") && host.endsWith("]") && host.includes(":"))
        const exchange = parsed.toString()
        if (parsed.username !== "" || parsed.password !== "" || parsed.hash !== "" || exchange.length > 256) {
            return undefined
        }
        return parsed.protocol === "https:" || (parsed.protocol === "http:" && (loopback || ipHost))
            ? { authorize, exchange }
            : undefined
    } catch {
        // allow-silent: Malformed redirect URI is rejected as invalid_input
        return undefined
    }
}

function canonicalOAuthText(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length > 0 &&
        value.length <= 256 &&
        value.isWellFormed() &&
        // oxlint-disable-next-line no-control-regex -- matches Fluxer's OAuth canonical string rule
        value === value.replace(/[\u000c\u202e]/g, "").trim()
    )
}

const accessTokenValidationMessage = "Access token must be 1 to 4096 printable ASCII characters without spaces"

function canonicalOAuthToken(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length > 0 &&
        value.length <= maxOAuthTokenLength &&
        value.isWellFormed() &&
        // oxlint-disable-next-line no-control-regex -- rejects ASCII control characters and bidi override in OAuth tokens
        !/[\u0000-\u001f\u007f\u202e]/.test(value) &&
        value === value.trim()
    )
}

function decodeOAuthTokens(value: unknown): OAuthTokens | undefined {
    if (
        !record(value) ||
        typeof value.access_token !== "string" ||
        value.access_token.length === 0 ||
        typeof value.refresh_token !== "string" ||
        value.refresh_token.length === 0 ||
        typeof value.token_type !== "string" ||
        value.token_type.toLowerCase() !== "bearer" ||
        (value.scope !== undefined && typeof value.scope !== "string") ||
        typeof value.expires_in !== "number" ||
        !Number.isSafeInteger(value.expires_in) ||
        value.expires_in < 0
    ) {
        return undefined
    }
    const scopes =
        value.scope === undefined || value.scope.length === 0
            ? Object.freeze([])
            : Object.freeze(value.scope.split(/[\s+]+/).filter(Boolean))
    return Object.freeze({
        accessToken: value.access_token,
        refreshToken: value.refresh_token,
        tokenType: "Bearer",
        expiresInSeconds: value.expires_in,
        scopes,
    })
}

const isOptionalNullableInt32 = (value: unknown): value is number | null | undefined =>
    value === undefined || value === null || int32(value)

const isOptionalNullableBoolean = (value: unknown): value is boolean | null | undefined =>
    value === undefined || value === null || typeof value === "boolean"

function decodeEdgeOAuthIdentity(value: unknown): OAuthIdentity | undefined {
    if (
        !record(value) ||
        !identifier(value.id) ||
        typeof value.username !== "string" ||
        typeof value.discriminator !== "string"
    ) {
        return undefined
    }
    if (
        (value.global_name !== null && typeof value.global_name !== "string") ||
        (value.avatar !== null && typeof value.avatar !== "string") ||
        (value.avatar_color !== null && !int32(value.avatar_color)) ||
        typeof value.bot !== "boolean" ||
        typeof value.system !== "boolean"
    ) {
        return undefined
    }
    if (
        !optionalNullableText(value.email) ||
        !isOptionalNullableBoolean(value.verified) ||
        (value.flags !== undefined && !int32(value.flags))
    ) {
        return undefined
    }
    return Object.freeze({
        id: value.id,
        username: value.username,
        discriminator: value.discriminator,
        displayName: value.global_name,
        avatar: value.avatar,
        avatarColor: value.avatar_color,
        isBot: value.bot,
        isSystem: value.system,
        ...(value.email === undefined ? {} : { email: value.email }),
        ...(value.verified === undefined ? {} : { verified: value.verified }),
        ...(value.flags === undefined ? {} : { flags: value.flags }),
    })
}

function decodeEdgeTokenInfo(value: unknown): OAuthAuthorization | undefined {
    if (!record(value) || !record(value.application)) return undefined
    const app = value.application
    if (
        !identifier(app.id) ||
        typeof app.name !== "string" ||
        (app.icon !== null && typeof app.icon !== "string") ||
        (app.description !== null && typeof app.description !== "string") ||
        typeof app.bot_public !== "boolean" ||
        typeof app.bot_require_code_grant !== "boolean" ||
        !isDenseArrayOf(value.scopes, isString) ||
        typeof value.expires !== "string" ||
        Number.isNaN(Date.parse(value.expires))
    ) {
        return undefined
    }
    const user = value.user === undefined ? undefined : decodeEdgeOAuthIdentity(value.user)
    if (value.user !== undefined && user === undefined) return undefined
    return Object.freeze({
        application: Object.freeze({
            id: app.id,
            name: app.name,
            icon: app.icon,
            description: app.description,
            botPublic: app.bot_public,
            botRequireCodeGrant: app.bot_require_code_grant,
        }),
        scopes: Object.freeze([...(value.scopes as string[])]),
        expiresAt: value.expires,
        ...(user === undefined ? {} : { user }),
    })
}

function decodeEdgeCurrentUserExtras(
    value: Record<string, unknown>,
): Pick<EdgeCurrentUser, "flags" | "email" | "verified" | "banner" | "accentColor" | "bio"> | undefined {
    if (
        (value.flags !== undefined && !int32(value.flags)) ||
        !optionalNullableText(value.email) ||
        !isOptionalNullableBoolean(value.verified) ||
        !optionalNullableText(value.banner) ||
        !isOptionalNullableInt32(value.accent_color) ||
        !optionalNullableText(value.bio)
    ) {
        return undefined
    }
    return {
        ...(value.flags === undefined ? {} : { flags: value.flags }),
        ...(value.email === undefined ? {} : { email: value.email }),
        // Without the email scope, Fluxer sends email null and verified false for everyone
        ...(value.verified === undefined || typeof value.email !== "string" ? {} : { verified: value.verified }),
        ...(value.banner === undefined ? {} : { banner: value.banner }),
        ...(value.accent_color === undefined ? {} : { accentColor: value.accent_color }),
        ...(value.bio === undefined ? {} : { bio: value.bio }),
    }
}

function decodeEdgeCurrentUser(value: unknown): EdgeCurrentUser | undefined {
    if (
        !record(value) ||
        !identifier(value.id) ||
        typeof value.username !== "string" ||
        (value.discriminator !== undefined && typeof value.discriminator !== "string") ||
        !optionalNullableText(value.global_name) ||
        !optionalNullableText(value.avatar) ||
        !isOptionalNullableInt32(value.avatar_color) ||
        (value.bot !== undefined && typeof value.bot !== "boolean") ||
        (value.system !== undefined && typeof value.system !== "boolean")
    ) {
        return undefined
    }
    const extras = decodeEdgeCurrentUserExtras(value)
    if (extras === undefined) return undefined
    return Object.freeze({
        id: value.id,
        username: value.username,
        discriminator: value.discriminator ?? "0",
        displayName: value.global_name ?? null,
        avatar: value.avatar ?? null,
        avatarColor: value.avatar_color ?? null,
        isBot: value.bot === true,
        isSystem: value.system === true,
        ...extras,
    })
}

function decodeEdgeGuildPermissions(value: unknown): bigint | undefined {
    if (value === undefined) return 0n
    if (typeof value === "string") {
        if (value.length > 20 || !/^(0|[1-9][0-9]*)$/.test(value)) return undefined
        const parsed = BigInt(value)
        return parsed <= maxPermissionBits ? parsed : undefined
    }
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
        return BigInt(value)
    }
    return undefined
}

function decodeEdgeGuildSummaryList(value: unknown): readonly EdgeGuildSummary[] | undefined {
    if (!Array.isArray(value)) return undefined
    const guilds: EdgeGuildSummary[] = []
    for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) return undefined
        const item: unknown = value[index]
        if (!record(item) || !identifier(item.id) || typeof item.name !== "string") return undefined
        if (item.icon !== null && item.icon !== undefined && typeof item.icon !== "string") return undefined
        if (item.owner_id !== null && item.owner_id !== undefined && !identifier(item.owner_id)) return undefined
        if (!isDenseArrayOf(item.features, isString)) return undefined
        const permissions = decodeEdgeGuildPermissions(item.permissions)
        if (permissions === undefined) return undefined
        guilds.push(
            Object.freeze({
                id: item.id,
                name: item.name,
                icon: item.icon ?? null,
                ownerId: identifier(item.owner_id) ? item.owner_id : null,
                owner: item.owner === true,
                permissions,
                features: Object.freeze([...(item.features as string[])]),
            }),
        )
    }
    return Object.freeze(guilds)
}

function decodeJsonWith<T>(
    bytes: Uint8Array | undefined,
    parser: (value: unknown) => T | undefined,
    label: string,
): { readonly ok: true; readonly data: T } | { readonly ok: false; readonly message: string } {
    if (bytes === undefined || bytes.byteLength === 0) return { ok: false, message: `Empty ${label} response body` }
    let parsed: unknown
    try {
        parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown
    } catch {
        // allow-silent: Non-JSON payload returns invalid_response
        return { ok: false, message: `Invalid JSON in ${label} response` }
    }
    const decoded = parser(parsed)
    return decoded === undefined
        ? { ok: false, message: `Malformed ${label} response payload` }
        : { ok: true, data: decoded }
}

function appendOAuthBotParams(query: URLSearchParams, input: EdgeOAuthAuthorizeInput, hasBotScope: boolean): void {
    const hasInstallParam =
        input.guildId !== undefined ||
        input.channelId !== undefined ||
        input.permissions !== undefined ||
        input.disableGuildSelect !== undefined
    if (hasInstallParam && !hasBotScope) {
        throw new ConfigurationError("configuration", "Bot installation parameters require the bot scope")
    }
    const guildId = input.guildId === undefined ? undefined : inputId(input.guildId)
    const channelId = input.channelId === undefined ? undefined : inputId(input.channelId)
    if (input.guildId !== undefined && guildId === undefined) {
        throw new ConfigurationError("guildId", "OAuth guildId must be a decimal snowflake string")
    }
    if (input.channelId !== undefined && channelId === undefined) {
        throw new ConfigurationError("channelId", "OAuth channelId must be a decimal snowflake string")
    }
    if (guildId !== undefined && channelId !== undefined) {
        throw new ConfigurationError("channelId", "OAuth guildId and channelId are mutually exclusive")
    }
    if (
        input.permissions !== undefined &&
        (typeof input.permissions !== "bigint" || input.permissions < 0n || input.permissions > maxPermissionBits)
    ) {
        throw new ConfigurationError("configuration", "OAuth permissions must be an unsigned 64-bit bigint")
    }
    if (input.disableGuildSelect !== undefined && typeof input.disableGuildSelect !== "boolean") {
        throw new ConfigurationError("configuration", "OAuth disableGuildSelect must be a boolean")
    }
    if (guildId !== undefined) query.set("guild_id", guildId)
    if (channelId !== undefined) query.set("channel_id", channelId)
    if (input.permissions !== undefined) query.set("permissions", input.permissions.toString())
    if (input.disableGuildSelect !== undefined) query.set("disable_guild_select", String(input.disableGuildSelect))
}

function buildEdgeAuthorizeUrl(clientId: string, webappUrl: string, input: EdgeOAuthAuthorizeInput): string {
    if (!isPlainObject(input))
        throw new ConfigurationError("configuration", "OAuth authorizeUrl input must be an object")
    const redirect = normalizeOAuthRedirectUri(input.redirectUri)
    if (redirect === undefined) {
        throw new ConfigurationError(
            "configuration",
            "Redirect URI must be HTTPS, or HTTP for loopback or IP hosts, without credentials or fragment",
        )
    }
    if (!canonicalOAuthText(input.state)) {
        throw new ConfigurationError(
            "configuration",
            "OAuth state must be 1 through 256 characters without surrounding whitespace",
        )
    }
    if (typeof input.codeChallenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(input.codeChallenge)) {
        throw new ConfigurationError("configuration", "PKCE codeChallenge must contain exactly 43 base64url characters")
    }
    if (!Array.isArray(input.scopes) || input.scopes.length === 0 || input.scopes.length > 256) {
        throw new ConfigurationError("configuration", "OAuth scopes must be a non-empty array of supported scopes")
    }
    const scopeSet = new Set<string>()
    for (let index = 0; index < input.scopes.length; index += 1) {
        if (!Object.hasOwn(input.scopes, index)) {
            throw new ConfigurationError("configuration", "OAuth scopes must contain only supported Fluxer scopes")
        }
        const scope = input.scopes[index]
        if (typeof scope !== "string" || !validOAuthScopes.has(scope)) {
            throw new ConfigurationError("configuration", "OAuth scopes must contain only supported Fluxer scopes")
        }
        scopeSet.add(scope)
    }
    const scopes = [...scopeSet]
    if (input.prompt !== undefined && input.prompt !== "consent" && input.prompt !== "none") {
        throw new ConfigurationError("configuration", 'OAuth prompt must be "consent" or "none"')
    }
    const url = new URL("oauth2/authorize", `${webappUrl}/`)
    const query = new URLSearchParams({
        client_id: clientId,
        response_type: "code",
        redirect_uri: redirect.authorize,
        scope: scopes.join(" "),
        state: input.state,
        code_challenge: input.codeChallenge,
        code_challenge_method: "S256",
    })
    appendOAuthBotParams(query, input, scopes.includes("bot"))
    if (input.prompt !== undefined) query.set("prompt", input.prompt)
    url.search = query.toString()
    return url.toString()
}

/**
 * Create a stateless Fetch-only Fluxer OAuth2 client with synchronous Web Crypto PKCE and state generation,
 * authorization URL construction, code exchange, refresh, revocation, token inspection (`/v1/oauth2/@me`) and
 * delegated user/guild reads
 *
 * @category Edge
 */
export function createEdgeOAuthClient(options: EdgeOAuthClientOptions): EdgeOAuthClient {
    if (!isPlainObject(options)) throw new ConfigurationError("configuration", "Edge OAuth options must be an object")
    const clientId = inputId(options.clientId)
    if (clientId === undefined) {
        throw new ConfigurationError("configuration", "Edge OAuth clientId must be a decimal application ID string")
    }
    const clientSecret = options.clientSecret
    if (
        clientSecret !== undefined &&
        (typeof clientSecret !== "string" || clientSecret.length === 0 || headerUnsafeValuePattern.test(clientSecret))
    ) {
        throw new ConfigurationError(
            "configuration",
            "Edge OAuth clientSecret must be a non-empty string without CR, LF or NUL characters",
        )
    }
    const clientAuthMethod = options.clientAuthMethod ?? "basic"
    if (clientAuthMethod !== "basic" && clientAuthMethod !== "body") {
        throw new ConfigurationError("configuration", 'Edge OAuth clientAuthMethod must be "basic" or "body"')
    }
    if (options.allowInsecure !== undefined && typeof options.allowInsecure !== "boolean") {
        throw new ConfigurationError("configuration", "Edge OAuth allowInsecure must be a boolean")
    }
    if (options.instance !== undefined && !isPlainObject(options.instance)) {
        throw new ConfigurationError("instance", "The edge option instance must be an object")
    }
    const allowInsecure = options.allowInsecure === true
    const defaultTimeout = validateTimeoutMs(options.timeoutMs, defaultRequestTimeoutMs)
    const rawApiBase: unknown =
        options.apiBaseUrl !== undefined
            ? options.apiBaseUrl
            : options.instance !== undefined
              ? `${withoutEndSlashes(readInstanceEndpoint(options.instance, "apiPublic"))}/v1`
              : hostedApiBase
    const rawWebapp: unknown =
        options.webappUrl !== undefined
            ? options.webappUrl
            : options.instance !== undefined
              ? readInstanceEndpoint(options.instance, "webapp")
              : hostedOrigin
    const apiBaseUrl = validateBaseUrl(rawApiBase, "instance", allowInsecure)
    const webappUrl = validateBaseUrl(rawWebapp, "instance", allowInsecure)
    const http = resolveEdgeTransport(options.fetch, options.userAgent)

    const clientAuthHeaders = (): Record<string, string> => ({
        "Content-Type": "application/x-www-form-urlencoded",
        ...(clientSecret !== undefined && clientAuthMethod === "basic"
            ? { Authorization: `Basic ${encodeUtf8Base64(`${clientId}:${clientSecret}`)}` }
            : {}),
    })

    // Fluxer refuses every token request without the secret, even with PKCE
    // (fluxer_api/src/api/oauth/OAuth2Service.ts:273-279 at dceea4e2)
    const missingSecret = (): EdgeResult<never> | undefined =>
        clientSecret === undefined
            ? edgeError(0, "invalid_input", "Edge OAuth clientSecret is required to exchange, refresh or revoke tokens")
            : undefined

    const applyClientAuthBody = (form: URLSearchParams): void => {
        if (clientAuthMethod === "body" && clientSecret !== undefined) {
            form.set("client_id", clientId)
            form.set("client_secret", clientSecret)
        }
    }

    const validateAccessToken = (token: unknown): string | undefined =>
        typeof token === "string" && token.length <= maxOAuthTokenLength && bearerAccessTokenPattern.test(token)
            ? token
            : undefined

    return Object.freeze({
        createPkce,
        createState,
        authorizeUrl: (input: EdgeOAuthAuthorizeInput): string => buildEdgeAuthorizeUrl(clientId, webappUrl, input),
        async exchangeCode(
            input: EdgeOAuthCodeExchangeInput,
            requestOptions?: EdgeRequestOptions,
        ): Promise<EdgeResult<OAuthTokens>> {
            const secretFailure = missingSecret()
            if (secretFailure) return secretFailure
            if (!record(input)) return edgeError(0, "invalid_input", "OAuth code exchange input must be an object")
            if (!canonicalOAuthText(input.code)) {
                return edgeError(0, "invalid_input", "Authorization code must be 1 through 256 characters")
            }
            const redirect = normalizeOAuthRedirectUri(input.redirectUri)
            if (redirect === undefined) return edgeError(0, "invalid_input", "Redirect URI is invalid")
            if (typeof input.codeVerifier !== "string" || !/^[A-Za-z0-9._~-]{43,128}$/.test(input.codeVerifier)) {
                return edgeError(0, "invalid_input", "PKCE codeVerifier must be 43 through 128 unreserved characters")
            }
            const validatedOptions = validateEdgeRequestOptions(requestOptions, defaultTimeout)
            if (!validatedOptions.ok) return validatedOptions.error
            const form = new URLSearchParams({
                grant_type: "authorization_code",
                code: input.code,
                redirect_uri: redirect.exchange,
                code_verifier: input.codeVerifier,
            })
            applyClientAuthBody(form)
            return executeEdgeHttp({
                http,
                url: `${apiBaseUrl}/oauth2/token`,
                init: { method: "POST", headers: clientAuthHeaders(), body: form.toString() },
                timeoutMs: validatedOptions.timeoutMs,
                maxBytes: defaultMaxOAuthBytes,
                callerSignal: validatedOptions.signal,
                decode: (_response, bytes) => decodeJsonWith(bytes, decodeOAuthTokens, "OAuth token"),
            })
        },
        async refreshToken(
            refreshToken: string,
            requestOptions?: EdgeRequestOptions,
        ): Promise<EdgeResult<OAuthTokens>> {
            const secretFailure = missingSecret()
            if (secretFailure) return secretFailure
            if (!canonicalOAuthToken(refreshToken)) {
                return edgeError(
                    0,
                    "invalid_input",
                    "Refresh token must be 1 through 4,096 characters without control characters or surrounding whitespace",
                )
            }
            const validatedOptions = validateEdgeRequestOptions(requestOptions, defaultTimeout)
            if (!validatedOptions.ok) return validatedOptions.error
            const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken })
            applyClientAuthBody(form)
            return executeEdgeHttp({
                http,
                url: `${apiBaseUrl}/oauth2/token`,
                init: { method: "POST", headers: clientAuthHeaders(), body: form.toString() },
                timeoutMs: validatedOptions.timeoutMs,
                maxBytes: defaultMaxOAuthBytes,
                callerSignal: validatedOptions.signal,
                decode: (_response, bytes) => decodeJsonWith(bytes, decodeOAuthTokens, "OAuth token"),
            })
        },
        async revokeToken(input: EdgeOAuthRevokeInput, requestOptions?: EdgeRequestOptions): Promise<EdgeResult<void>> {
            const secretFailure = missingSecret()
            if (secretFailure) return secretFailure
            if (!record(input)) {
                return edgeError(0, "invalid_input", "Revocation input must be an object")
            }
            if (!canonicalOAuthToken(input.token)) {
                return edgeError(
                    0,
                    "invalid_input",
                    "Revocation token must be 1 through 4,096 characters without control characters or surrounding whitespace",
                )
            }
            if (
                input.tokenTypeHint !== undefined &&
                input.tokenTypeHint !== "access_token" &&
                input.tokenTypeHint !== "refresh_token"
            ) {
                return edgeError(0, "invalid_input", 'Token type hint must be "access_token" or "refresh_token"')
            }
            const validatedOptions = validateEdgeRequestOptions(requestOptions, defaultTimeout)
            if (!validatedOptions.ok) return validatedOptions.error
            const form = new URLSearchParams({
                token: input.token,
                token_type_hint: input.tokenTypeHint ?? "refresh_token",
            })
            applyClientAuthBody(form)
            return executeEdgeHttp<void>({
                http,
                url: `${apiBaseUrl}/oauth2/token/revoke`,
                init: { method: "POST", headers: clientAuthHeaders(), body: form.toString() },
                timeoutMs: validatedOptions.timeoutMs,
                maxBytes: defaultMaxOAuthBytes,
                callerSignal: validatedOptions.signal,
                decode: () => ({ ok: true, data: undefined }),
            })
        },
        async fetchTokenInfo(
            accessToken: string,
            requestOptions?: EdgeRequestOptions,
        ): Promise<EdgeResult<OAuthAuthorization>> {
            const safeToken = validateAccessToken(accessToken)
            if (safeToken === undefined) {
                return edgeError(0, "invalid_input", accessTokenValidationMessage)
            }
            const validatedOptions = validateEdgeRequestOptions(requestOptions, defaultTimeout)
            if (!validatedOptions.ok) return validatedOptions.error
            return executeEdgeHttp({
                http,
                url: `${apiBaseUrl}/oauth2/@me`,
                init: { method: "GET", headers: { Authorization: `Bearer ${safeToken}` } },
                timeoutMs: validatedOptions.timeoutMs,
                maxBytes: defaultMaxOAuthBytes,
                callerSignal: validatedOptions.signal,
                decode: (_response, bytes) => decodeJsonWith(bytes, decodeEdgeTokenInfo, "OAuth token info"),
            })
        },
        async fetchCurrentUser(
            accessToken: string,
            requestOptions?: EdgeRequestOptions,
        ): Promise<EdgeResult<EdgeCurrentUser>> {
            const safeToken = validateAccessToken(accessToken)
            if (safeToken === undefined) {
                return edgeError(0, "invalid_input", accessTokenValidationMessage)
            }
            const validatedOptions = validateEdgeRequestOptions(requestOptions, defaultTimeout)
            if (!validatedOptions.ok) return validatedOptions.error
            return executeEdgeHttp({
                http,
                url: `${apiBaseUrl}/users/@me`,
                init: { method: "GET", headers: { Authorization: `Bearer ${safeToken}` } },
                timeoutMs: validatedOptions.timeoutMs,
                maxBytes: defaultMaxOAuthBytes,
                callerSignal: validatedOptions.signal,
                decode: (_response, bytes) => decodeJsonWith(bytes, decodeEdgeCurrentUser, "current user"),
            })
        },
        async fetchCurrentUserGuilds(
            accessToken: string,
            query?: EdgeGuildListQuery,
            requestOptions?: EdgeRequestOptions,
        ): Promise<EdgeResult<readonly EdgeGuildSummary[]>> {
            const safeToken = validateAccessToken(accessToken)
            if (safeToken === undefined) {
                return edgeError(0, "invalid_input", accessTokenValidationMessage)
            }
            if (query !== undefined && !record(query)) {
                return edgeError(0, "invalid_input", "Guild pagination query must be an object")
            }
            const params = new URLSearchParams()
            if (query?.before !== undefined) {
                const before = inputId(query.before)
                if (before === undefined)
                    return edgeError(0, "invalid_input", "Pagination cursor before must be a decimal ID")
                params.set("before", before)
            }
            if (query?.after !== undefined) {
                const after = inputId(query.after)
                if (after === undefined)
                    return edgeError(0, "invalid_input", "Pagination cursor after must be a decimal ID")
                params.set("after", after)
            }
            if (query?.limit !== undefined) {
                if (
                    typeof query.limit !== "number" ||
                    !Number.isSafeInteger(query.limit) ||
                    query.limit < 1 ||
                    query.limit > 200
                ) {
                    return edgeError(0, "invalid_input", "Guild list limit must be an integer from 1 through 200")
                }
                params.set("limit", String(query.limit))
            }
            const validatedOptions = validateEdgeRequestOptions(requestOptions, defaultTimeout)
            if (!validatedOptions.ok) return validatedOptions.error
            const suffix = params.size === 0 ? "" : `?${params}`
            return executeEdgeHttp({
                http,
                url: `${apiBaseUrl}/users/@me/guilds${suffix}`,
                init: { method: "GET", headers: { Authorization: `Bearer ${safeToken}` } },
                timeoutMs: validatedOptions.timeoutMs,
                maxBytes: defaultMaxOAuthBytes,
                callerSignal: validatedOptions.signal,
                decode: (_response, bytes) => decodeJsonWith(bytes, decodeEdgeGuildSummaryList, "current user guilds"),
            })
        },
    })
}

// ---------------------------------------------------------------------------
// 4. Stateless Fetch-only Webhook Client (createEdgeWebhookClient)
// ---------------------------------------------------------------------------

const edgeWebhookFlags = MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications
const invalidWebhookFlags = "Edge webhooks support only SuppressEmbeds and SuppressNotifications"

function validEdgeWebhookFlags(value: unknown): boolean {
    return value === undefined || (int32(value) && value >= 0 && (value & ~edgeWebhookFlags) === 0)
}

function validateEdgeAllowedMentions(
    value: unknown,
    parseMentions: boolean,
): { readonly ok: true; readonly encoded: Record<string, unknown> } | { readonly ok: false; readonly message: string } {
    const input = value === undefined ? AllowedMentions.none : value
    if (!record(input)) {
        return { ok: false, message: "Webhook allowedMentions must be a plain object" }
    }
    const { everyone, repliedUser, users: rawUsers, roles: rawRoles } = input
    const parse = [
        ...(rawUsers === "all" ? ["users"] : []),
        ...(rawRoles === "all" ? ["roles"] : []),
        ...(everyone === true ? ["everyone"] : []),
    ]
    if (everyone !== undefined && typeof everyone !== "boolean") {
        return { ok: false, message: "Webhook allowedMentions.everyone must be a boolean" }
    }
    if (repliedUser !== undefined && typeof repliedUser !== "boolean") {
        return { ok: false, message: "Webhook allowedMentions.repliedUser must be a boolean" }
    }
    const users = rawUsers === undefined || rawUsers === "all" ? [] : inputIds(rawUsers, 100)
    if (users === undefined) {
        return {
            ok: false,
            message: 'Webhook allowedMentions.users must be "all" or an array of at most 100 decimal user IDs',
        }
    }
    const roles = rawRoles === undefined || rawRoles === "all" ? [] : inputIds(rawRoles, 100)
    if (roles === undefined) {
        return {
            ok: false,
            message: 'Webhook allowedMentions.roles must be "all" or an array of at most 100 decimal role IDs',
        }
    }
    if (parseMentions && parse.length > 0 && (users.length || roles.length)) {
        return {
            ok: false,
            message: 'Webhook mentions cannot combine listed user or role IDs with everyone or "all"',
        }
    }
    return { ok: true, encoded: { parse, users, roles, replied_user: repliedUser ?? false } }
}

function encodeEdgeEmbeds(
    rawEmbeds: unknown,
    emptyIsAbsent = false,
):
    | { readonly ok: true; readonly embeds: readonly Record<string, unknown>[] | undefined }
    | { readonly ok: false; readonly message: string } {
    if (rawEmbeds === undefined) return { ok: true, embeds: undefined }
    if (!Array.isArray(rawEmbeds)) {
        return { ok: false, message: "Webhook embeds must be an array of embed objects" }
    }
    const encoded: Record<string, unknown>[] = []
    for (let index = 0; index < rawEmbeds.length; index += 1) {
        if (!Object.hasOwn(rawEmbeds, index)) {
            return { ok: false, message: "Each webhook embed must be an object or EmbedBuilder" }
        }
        const raw = rawEmbeds[index]
        let embed: unknown
        try {
            embed = raw instanceof EmbedBuilder ? raw.build() : raw
        } catch {
            // allow-silent: Invalid EmbedBuilder returns structured invalid_input result
            return { ok: false, message: "Each webhook embed must be an object or EmbedBuilder" }
        }
        if (!isRecordValue(embed)) {
            return { ok: false, message: "Each webhook embed must be an object or EmbedBuilder" }
        }
        const candidate = embed
        if (candidate.author !== undefined && !isPlainObject(candidate.author)) {
            return { ok: false, message: "Webhook embed author must be an object" }
        }
        if (candidate.footer !== undefined && !isPlainObject(candidate.footer)) {
            return { ok: false, message: "Webhook embed footer must be an object" }
        }
        if (candidate.image !== undefined && !isPlainObject(candidate.image)) {
            return { ok: false, message: "Webhook embed image must be an object" }
        }
        if (candidate.thumbnail !== undefined && !isPlainObject(candidate.thumbnail)) {
            return { ok: false, message: "Webhook embed thumbnail must be an object" }
        }
        if (candidate.fields !== undefined && !isDenseArrayOf(candidate.fields, isRecordValue)) {
            return { ok: false, message: "Webhook embed fields must be an array of objects" }
        }
        const rawColor = candidate.color
        const color = emptyIsAbsent && rawColor === "" ? "" : parseEmbedColor(rawColor)
        if (rawColor !== undefined && color === undefined) return { ok: false, message: embedColorExplanation }
        const projected = encodeEdgeEmbed(embed as EmbedInput, color)
        const checked = emptyIsAbsent ? keptEmbed(projected) : projected
        if (checked instanceof InputValidationFailure) return { ok: false, message: checked.detail.explanation }
        encoded.push(checked)
    }
    return { ok: true, embeds: encoded }
}

function encodeEdgeEmbed(embed: EmbedInput, color: number | "" | undefined): Record<string, unknown> {
    return {
        ...(embed.title === undefined ? {} : { title: embed.title }),
        ...(embed.description === undefined ? {} : { description: embed.description }),
        ...(embed.url === undefined ? {} : { url: embed.url }),
        ...(color === undefined ? {} : { color }),
        ...(embed.timestamp === undefined ? {} : { timestamp: embed.timestamp }),
        ...(embed.author === undefined
            ? {}
            : {
                  author: {
                      name: embed.author.name,
                      ...(embed.author.url === undefined ? {} : { url: embed.author.url }),
                      ...(embed.author.iconUrl === undefined ? {} : { icon_url: embed.author.iconUrl }),
                  },
              }),
        ...(embed.footer === undefined
            ? {}
            : {
                  footer: {
                      text: embed.footer.text,
                      ...(embed.footer.iconUrl === undefined ? {} : { icon_url: embed.footer.iconUrl }),
                  },
              }),
        ...(embed.image === undefined
            ? {}
            : {
                  image: {
                      url: embed.image.url,
                      ...(embed.image.description === undefined ? {} : { description: embed.image.description }),
                  },
              }),
        ...(embed.thumbnail === undefined
            ? {}
            : {
                  thumbnail: {
                      url: embed.thumbnail.url,
                      ...(embed.thumbnail.description === undefined
                          ? {}
                          : { description: embed.thumbnail.description }),
                  },
              }),
        ...(embed.fields === undefined
            ? {}
            : {
                  fields: embed.fields.map((field) => ({
                      name: field.name,
                      value: field.value,
                      ...(field.inline === undefined ? {} : { inline: field.inline }),
                  })),
              }),
    }
}

function decodeEdgeWebhookMessage(value: unknown): EdgeWebhookMessage | undefined {
    if (!record(value) || !identifier(value.id) || !identifier(value.channel_id) || typeof value.content !== "string") {
        return undefined
    }
    const poll = value.poll == null ? value.poll : decodePoll(value.poll)
    if (value.poll != null && !poll) return undefined
    const embeds = Array.isArray(value.embeds)
        ? value.embeds
              .filter((entry): entry is Record<string, unknown> => record(entry))
              .map((entry) => Object.freeze({ ...entry }))
        : []
    return Object.freeze({
        id: value.id,
        channelId: value.channel_id,
        content: value.content,
        ...(identifier(value.webhook_id) ? { webhookId: value.webhook_id } : {}),
        ...(typeof value.timestamp === "string" ? { createdAt: value.timestamp } : {}),
        ...(value.edited_timestamp === null || typeof value.edited_timestamp === "string"
            ? { editedAt: value.edited_timestamp }
            : {}),
        embeds: Object.freeze(embeds),
        ...(poll === undefined ? {} : { poll }),
        ...(int32(value.flags) ? { flags: value.flags } : {}),
    })
}

function resolveWebhookApiBase(options: EdgeWebhookClientOptions): string {
    const allowInsecure = options.allowInsecure === true
    if (options.apiBaseUrl !== undefined) {
        return validateBaseUrl(options.apiBaseUrl, "instance", allowInsecure)
    }
    if (options.instance !== undefined) {
        if (!isPlainObject(options.instance)) {
            throw new ConfigurationError("instance", "The edge option instance must be an object")
        }
        if ("endpoints" in options.instance) {
            const base = `${withoutEndSlashes(readInstanceEndpoint(options.instance, "apiPublic"))}/v1`
            return validateBaseUrl(base, "instance", allowInsecure)
        }
        const inst = options.instance as { readonly url?: unknown; readonly allowInsecure?: unknown }
        if (inst.allowInsecure !== undefined && typeof inst.allowInsecure !== "boolean") {
            throw new ConfigurationError("instance", "The edge option instance.allowInsecure must be a boolean")
        }
        const instanceAllowInsecure = allowInsecure || inst.allowInsecure === true
        const origin = validateBaseUrl(inst.url, "instance", instanceAllowInsecure)
        return `${origin}/api/v1`
    }
    return hostedApiBase
}

function serializeEdgeWebhookSendPayload(
    normalized: EdgeWebhookMessageInput,
    threadName: string | undefined,
): { readonly ok: true; readonly body: string } | { readonly ok: false; readonly message: string } {
    const { appliedTagIds, content, flags } = normalized
    if (!validEdgeWebhookFlags(flags)) return { ok: false, message: invalidWebhookFlags }
    const tagIds = appliedTagIds === undefined ? undefined : inputIds(appliedTagIds, 5)
    if (appliedTagIds !== undefined && tagIds === undefined)
        return { ok: false, message: "Webhook appliedTagIds must be an array of at most 5 decimal tag IDs" }
    if (tagIds !== undefined && threadName === undefined)
        return { ok: false, message: "Webhook appliedTagIds requires threadName" }
    const allowedMentionsResult = validateEdgeAllowedMentions(normalized.allowedMentions, content !== undefined)
    if (!allowedMentionsResult.ok) return allowedMentionsResult
    const embedsResult = encodeEdgeEmbeds(normalized.embeds)
    if (!embedsResult.ok) return embedsResult
    const poll = encodePoll(normalized.poll)
    if (poll instanceof InputValidationFailure) return { ok: false, message: poll.detail.explanation }
    let encodedNonce: string | undefined
    if (normalized.nonce !== undefined) {
        if (typeof normalized.nonce === "string") {
            if (normalized.nonce.length === 0 || normalized.nonce.length > 32) {
                return { ok: false, message: "Webhook nonce must be a non-empty string or nonnegative safe integer" }
            }
            encodedNonce = normalized.nonce
        } else if (
            typeof normalized.nonce === "number" &&
            Number.isSafeInteger(normalized.nonce) &&
            normalized.nonce >= 0
        ) {
            encodedNonce = String(normalized.nonce)
        } else {
            return { ok: false, message: "Webhook nonce must be a non-empty string or nonnegative safe integer" }
        }
    }
    const payload: Record<string, unknown> = {
        allowed_mentions: allowedMentionsResult.encoded,
        ...(content === undefined ? {} : { content }),
        ...(embedsResult.embeds === undefined ? {} : { embeds: embedsResult.embeds }),
        ...(flags === undefined ? {} : { flags }),
        ...(normalized.tts === undefined ? {} : { tts: normalized.tts }),
        ...(encodedNonce === undefined ? {} : { nonce: encodedNonce }),
        ...(normalized.stickerIds === undefined ? {} : { sticker_ids: normalized.stickerIds }),
        poll,
        ...(normalized.username === undefined ? {} : { username: normalized.username }),
        ...(normalized.avatarUrl === undefined ? {} : { avatar_url: normalized.avatarUrl }),
        ...(threadName === undefined ? {} : { thread_name: threadName }),
        ...(tagIds === undefined ? {} : { applied_tags: tagIds }),
    }
    try {
        return { ok: true, body: JSON.stringify(payload) }
    } catch {
        // allow-silent: Unserializable webhook payload returns structured invalid_input result
        return { ok: false, message: "Webhook message payload must be JSON-serializable" }
    }
}

function makeEdgeWebhookClient(options: EdgeWebhookClientOptions): EdgeWebhookClient {
    if (!record(options)) throw new ConfigurationError("configuration", "Edge webhook options must be an object")
    if (options.allowInsecure !== undefined && typeof options.allowInsecure !== "boolean") {
        throw new ConfigurationError("configuration", "Edge webhook allowInsecure must be a boolean")
    }
    const id = inputId(options.id)
    if (id === undefined) {
        throw new ConfigurationError("configuration", "Edge webhook id must be a decimal snowflake string")
    }
    if (typeof options.token !== "string" || !webhookTokenPattern.test(options.token)) {
        throw new ConfigurationError(
            "token",
            "Edge webhook token must contain 1 through 256 letters, digits, underscores or hyphens",
        )
    }
    const defaultTimeout = validateTimeoutMs(options.timeoutMs, defaultRequestTimeoutMs)
    const apiBaseUrl = resolveWebhookApiBase(options)
    const http = resolveEdgeTransport(options.fetch, options.userAgent)
    const webhookUrl = `${apiBaseUrl}/webhooks/${id}/${encodeURIComponent(options.token)}`

    const messageUrl = (
        rawMessageId: string,
        rawThreadId: string | undefined,
    ): { readonly ok: true; readonly url: string } | { readonly ok: false; readonly message: string } => {
        const messageId = inputId(rawMessageId)
        if (messageId === undefined) return { ok: false, message: "Message ID must be a decimal snowflake string" }
        if (rawThreadId === undefined) return { ok: true, url: `${webhookUrl}/messages/${messageId}` }
        const threadId = inputId(rawThreadId)
        if (threadId === undefined) return { ok: false, message: "Thread ID must be a decimal snowflake string" }
        return { ok: true, url: `${webhookUrl}/messages/${messageId}?thread_id=${threadId}` }
    }

    return Object.freeze({
        id,
        async send(
            input: EdgeWebhookMessageInput | MessageBuilder<true> | string,
            sendOptions?: EdgeWebhookSendOptions,
        ): Promise<EdgeResult<EdgeWebhookMessage | undefined>> {
            const validatedOptions = validateEdgeRequestOptions(sendOptions, defaultTimeout)
            if (!validatedOptions.ok) return validatedOptions.error
            const wait = sendOptions?.wait ?? true
            if (typeof wait !== "boolean") return edgeError(0, "invalid_input", "Webhook wait option must be a boolean")
            const normalized: EdgeWebhookMessageInput =
                typeof input === "string" ? { content: input } : input instanceof MessageBuilder ? input.build() : input
            if (!record(normalized)) {
                return edgeError(0, "invalid_input", "Webhook message input must be a string, MessageBuilder or object")
            }
            if (normalized.attachments !== undefined)
                return edgeError(0, "invalid_input", "Edge webhook sends do not support attachments")
            if (normalized.messageReference !== undefined)
                return edgeError(0, "invalid_input", "Edge webhook sends do not support message references")
            const { threadId: rawMessageThread, threadName } = normalized
            const rawOptionThread = sendOptions?.threadId
            const messageThread = inputId(rawMessageThread)
            const optionThread = inputId(rawOptionThread)
            if (
                (rawMessageThread !== undefined && messageThread === undefined) ||
                (rawOptionThread !== undefined && optionThread === undefined)
            )
                return edgeError(0, "invalid_input", "Webhook threadId must be a decimal ID")
            if (messageThread !== undefined && optionThread !== undefined && messageThread !== optionThread)
                return edgeError(0, "invalid_input", "Webhook threadId must match in the message and send options")
            const threadId = messageThread ?? optionThread
            if (threadName !== undefined) {
                if (threadId !== undefined)
                    return edgeError(0, "invalid_input", "Webhook threadName cannot be combined with threadId")
                const length = typeof threadName === "string" ? normalizeText(threadName).length : 0
                if (typeof threadName !== "string" || length < 1 || length > 100)
                    return edgeError(
                        0,
                        "invalid_input",
                        "Webhook threadName must contain 1 through 100 UTF-16 code units after Fluxer's normalization",
                    )
            }
            const serialized = serializeEdgeWebhookSendPayload(normalized, threadName)
            if (!serialized.ok) return edgeError(0, "invalid_input", serialized.message)
            const params = new URLSearchParams({ wait: wait ? "true" : "false" })
            if (threadId !== undefined) params.set("thread_id", threadId)
            return executeEdgeHttp<EdgeWebhookMessage | undefined>({
                http,
                url: `${webhookUrl}?${params}`,
                init: {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: serialized.body,
                },
                timeoutMs: validatedOptions.timeoutMs,
                maxBytes: defaultMaxRestBytes,
                callerSignal: validatedOptions.signal,
                decode: (_response, bytes) =>
                    wait
                        ? decodeJsonWith(bytes, decodeEdgeWebhookMessage, "webhook message")
                        : { ok: true, data: undefined },
            })
        },
        async fetchMessage(
            messageId: string,
            messageOptions?: EdgeWebhookMessageOptions,
        ): Promise<EdgeResult<EdgeWebhookMessage>> {
            const validatedOptions = validateEdgeRequestOptions(messageOptions, defaultTimeout)
            if (!validatedOptions.ok) return validatedOptions.error
            const target = messageUrl(messageId, messageOptions?.threadId)
            if (!target.ok) return edgeError(0, "invalid_input", target.message)
            return executeEdgeHttp({
                http,
                url: target.url,
                init: { method: "GET" },
                timeoutMs: validatedOptions.timeoutMs,
                maxBytes: defaultMaxRestBytes,
                callerSignal: validatedOptions.signal,
                decode: (_response, bytes) => decodeJsonWith(bytes, decodeEdgeWebhookMessage, "webhook message"),
            })
        },
        async editMessage(
            messageId: string,
            input: EdgeWebhookMessageEdit | string,
            messageOptions?: EdgeWebhookMessageOptions,
        ): Promise<EdgeResult<EdgeWebhookMessage>> {
            const validatedOptions = validateEdgeRequestOptions(messageOptions, defaultTimeout)
            if (!validatedOptions.ok) return validatedOptions.error
            const target = messageUrl(messageId, messageOptions?.threadId)
            if (!target.ok) return edgeError(0, "invalid_input", target.message)
            const normalized = typeof input === "string" ? { content: input } : input
            if (!record(normalized)) {
                return edgeError(0, "invalid_input", "Webhook message edit must be a string or an object")
            }
            const unsupported = unsupportedKeyFailure(
                normalized,
                ["content", "embeds", "allowedMentions", "flags"],
                "input",
                "the webhook message edit",
            )
            if (unsupported) return edgeError(0, "invalid_input", unsupported.detail.explanation)
            const { content, flags } = normalized
            if (!validEdgeWebhookFlags(flags)) return edgeError(0, "invalid_input", invalidWebhookFlags)
            // Fluxer recomputes the stored mentions whenever allowed_mentions is present, so an omitted setting stays out
            const allowedMentionsResult =
                normalized.allowedMentions === undefined
                    ? undefined
                    : validateEdgeAllowedMentions(normalized.allowedMentions, true)
            if (allowedMentionsResult?.ok === false) return edgeError(0, "invalid_input", allowedMentionsResult.message)
            const embedsResult = encodeEdgeEmbeds(normalized.embeds, true)
            if (!embedsResult.ok) return edgeError(0, "invalid_input", embedsResult.message)
            const payload: Record<string, unknown> = {
                ...(allowedMentionsResult === undefined ? {} : { allowed_mentions: allowedMentionsResult.encoded }),
                ...(content === undefined ? {} : { content }),
                ...(embedsResult.embeds === undefined ? {} : { embeds: embedsResult.embeds }),
                ...(flags === undefined ? {} : { flags }),
            }
            let serializedPayload: string
            try {
                serializedPayload = JSON.stringify(payload)
            } catch {
                // allow-silent: Unserializable webhook edit payload returns structured invalid_input result
                return edgeError(0, "invalid_input", "Webhook message edit payload must be JSON-serializable")
            }
            return executeEdgeHttp({
                http,
                url: target.url,
                init: {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: serializedPayload,
                },
                timeoutMs: validatedOptions.timeoutMs,
                maxBytes: defaultMaxRestBytes,
                callerSignal: validatedOptions.signal,
                decode: (_response, bytes) => decodeJsonWith(bytes, decodeEdgeWebhookMessage, "webhook message"),
            })
        },
        async deleteMessage(messageId: string, messageOptions?: EdgeWebhookMessageOptions): Promise<EdgeResult<void>> {
            const validatedOptions = validateEdgeRequestOptions(messageOptions, defaultTimeout)
            if (!validatedOptions.ok) return validatedOptions.error
            const target = messageUrl(messageId, messageOptions?.threadId)
            if (!target.ok) return edgeError(0, "invalid_input", target.message)
            return executeEdgeHttp<void>({
                http,
                url: target.url,
                init: { method: "DELETE" },
                timeoutMs: validatedOptions.timeoutMs,
                maxBytes: defaultMaxRestBytes,
                callerSignal: validatedOptions.signal,
                decode: () => ({ ok: true, data: undefined }),
            })
        },
    })
}

/**
 * Create a stateless Fetch-only Fluxer webhook client for edge runtimes, callable with credentials or through fromUrl
 *
 * @category Edge
 */
export const createEdgeWebhookClient: CreateEdgeWebhookClient = /* @__PURE__ */ Object.assign(makeEdgeWebhookClient, {
    fromUrl(url: string | URL, options?: EdgeWebhookClientUrlOptions): EdgeWebhookClient {
        if (options !== undefined && !record(options)) {
            throw new ConfigurationError("configuration", "Edge webhook fromUrl options must be an object")
        }
        if (options !== undefined && (Object.hasOwn(options, "id") || Object.hasOwn(options, "token"))) {
            throw new ConfigurationError(
                "configuration",
                "Edge webhook fromUrl options must not set id or token because the URL provides credentials",
            )
        }
        const parsed = parseWebhookUrl(url)
        return makeEdgeWebhookClient({
            ...options,
            id: parsed.id,
            token: parsed.token,
            ...(options?.apiBaseUrl !== undefined || options?.instance !== undefined
                ? {}
                : parsed.apiBaseUrl === undefined
                  ? parsed.instance === undefined
                      ? {}
                      : { instance: parsed.instance }
                  : { apiBaseUrl: parsed.apiBaseUrl }),
        })
    },
})
