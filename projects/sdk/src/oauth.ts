import type { RequestOptions } from "./client.js"
import type { InstanceOptions } from "./instance.js"
import type { LoggingOptions } from "./logging.js"
import type { Observer } from "./observer.js"
import type { OAuthRestRoutes } from "./rest-routes.js"
import type { TransportOptions } from "./rest.js"
import type { ClientClosedError } from "./errors.js"
import {
    operationErrorMessage,
    operationFailureHint,
    safeProviderCode,
    safeResponseField,
    type ApiErrorDetail,
    type RequestCredential,
} from "./api-errors.js"
import { FluxerlyError, operationDetails } from "./errors.js"
import { freezeInputValidationDetail, type InputValidationDetail } from "./input-validation.js"
import type { User, UserConnection, UserPremiumType } from "./users.js"

/**
 * Choose which account data the user may share, or request bot installation, in authorizationUrl
 *
 * @category OAuth
 */
export const OAuthScopes: Readonly<{
    /** Read the consenting account's basic identity */
    Identify: "identify"
    /** Request the consenting account's email fields */
    Email: "email"
    /** Read the consenting account's community memberships */
    Guilds: "guilds"
    /** Read the consenting account's connected accounts */
    Connections: "connections"
    /** Include bot installation in the consent request */
    Bot: "bot"
}> = Object.freeze({
    Identify: "identify",
    Email: "email",
    Guilds: "guilds",
    Connections: "connections",
    Bot: "bot",
})

/** One supported authorization scope from OAuthScopes.
 * Returned token scopes remain strings because Fluxer can grant additional scopes unknown to this SDK
 *
 * @category OAuth
 */
export type OAuthScope = (typeof OAuthScopes)[keyof typeof OAuthScopes]

/** Create a server-side OAuth client for exchanging authorization codes with an application secret.
 * Keep the secret on the application server, not in browser code.
 * This client is separate from a bot-token client. The application handles the consent callback and stores tokens
 *
 * @category OAuth
 */
export interface OAuthConfig {
    /** Decimal Fluxer application ID */
    readonly clientId: string
    /** Application client secret retained until shutdown.
     * The client's logger keeps a copy to mask it while the client object is reachable. Drop the client object to release it
     */
    readonly clientSecret: string
    /** Omit for hosted Fluxer. A supplied instance requires its root URL and trusts its discovered service origins */
    readonly instance?: InstanceOptions
    /**
     * Log records for this OAuth client, with the same settings as the client option logging. Omit it for the default
     * console output of Info and above. A rejected client ID or secret logs a rest.rejected Warn record even when the
     * application handles the failure. Repeats follow logging.dedupe, which by default shows one per minute. A rejected
     * user access token is only returned. At Debug, each OAuth request logs one rest.request record with its method,
     * route, status and duration, never its query, form, body or Authorization value
     */
    readonly logging?: LoggingOptions
    /** Replace the HTTP fetch function or User-Agent header used by discovery and OAuth requests. WebSocket transport
     * settings are rejected because OAuth clients use HTTP only
     */
    readonly transport?: Pick<TransportOptions, "fetch" | "userAgent">
    /** Structured observation callback invoked synchronously after each finished OAuth HTTP request with route template,
     * status, duration and attempt count, never credentials or payloads
     */
    readonly observe?: Observer
}

/** Build the consent URL for an authorization-code request with PKCE.
 * The application keeps state and the PKCE verifier. When the callback arrives, it checks that state matches the sent value.
 * The SDK does not save these values, open a browser or handle the redirect.
 * Values are sampled once when authorizationUrl starts, then validated and encoded from that snapshot
 *
 * @category OAuth
 */
export interface OAuthAuthorizationInput {
    /** A redirect URI registered for the application, using HTTPS, or HTTP for a loopback host or an IP address such as
     * a LAN address, without embedded credentials or a fragment. The SDK applies Fluxer's normalization: It removes
     * U+000C and U+202E and trims surrounding whitespace. The result must contain 1–256 well-formed UTF-16 units and
     * match a registered redirect URI exactly. Fluxer keeps the URL's standard form with the code, such as
     * https://example.test/ for https://example.test, so that form must also fit 256 units
     */
    readonly redirectUri: string
    /** Provide 1–256 delegated or bot-installation scopes from OAuthScopes.
     * Supplied entries, including duplicates, count toward this SDK defensive limit.
     * Duplicates are removed in first-occurrence order before serialization
     */
    readonly scopes: readonly OAuthScope[]
    /** Unpredictable caller-generated value of 1–256 well-formed UTF-16 units, such as one from oauth.createState,
     * verified by the application on callback.
     * Surrounding whitespace, U+000C and U+202E are rejected, not removed, so accepted state is preserved exactly
     */
    readonly state: string
    /** Public hash challenge produced by oauth.createPkce, using S256 and exactly 43 base64url characters.
     * Retain the paired secret verifier for exchangeCode when the callback arrives
     */
    readonly codeChallenge: string
    /** Optional community installation target for the bot scope. This hint neither proves membership nor grants permissions */
    readonly guildId?: string
    /** Optional group-DM installation target for the bot scope. Mutually exclusive with guildId and not proof of installation */
    readonly channelId?: string
    /** Optional unsigned 64-bit bot permission bitfield, serialized as a decimal provider parameter without local authorization */
    readonly permissions?: bigint
    /** Ask the bot-installation consent page to hide community selection. This does not establish a selected target */
    readonly disableGuildSelect?: boolean
    /** Consent preference added to the URL. Fluxer's consent page currently ignores it, so users always see the consent
     * screen, even with "none" and an earlier grant, and no error=consent_required redirect follows
     */
    readonly prompt?: "consent" | "none"
}

/** Values received or retained by the application for exchangeCode after a consent callback.
 * Verify the callback's state before exchanging its code, since the SDK does not perform that check.
 * Values are sampled once when exchangeCode starts, then validated and transmitted from that snapshot
 *
 * @category OAuth
 */
export interface OAuthCodeExchangeInput {
    /** Callback code of 1–256 well-formed UTF-16 units to exchange for tokens.
     * Surrounding whitespace, U+000C and U+202E are rejected rather than changing the opaque credential.
     * A dispatched attempt may consume this one-use code even if its response is lost
     */
    readonly code: string
    /** The redirect URI used in the authorization request, under the same rules. The SDK sends its standard URL form,
     * such as https://example.test/ for https://example.test, because Fluxer compares the exchange with the form it
     * stored for the code
     */
    readonly redirectUri: string
    /** Original secret PKCE verifier, such as the verifier returned by oauth.createPkce.
     * Must contain 43–128 ASCII letters, digits or the characters - . _ ~
     */
    readonly codeVerifier: string
}

/** Credentials returned by a successful exchangeCode or refresh call.
 * Store and protect these values in the application, since the SDK does not retain them or schedule refreshes.
 * After a refresh, use the new credentials. The previous refresh token may no longer work
 *
 * @category OAuth
 */
export interface OAuthTokens {
    /** Bearer credential for delegated reads, not a bot token */
    readonly accessToken: string
    /** Credential for an explicit refresh call, which may rotate it */
    readonly refreshToken: string
    /** Authentication scheme for the access token */
    readonly tokenType: "Bearer"
    /** Provider-reported lifetime in seconds, not an absolute expiry or a scheduled refresh.
     * Fluxer names it expires_in
     */
    readonly expiresInSeconds: number
    /** Granted scopes as returned by Fluxer. They can differ from requested scopes.
     * Fluxer sends one space-separated scope string
     */
    readonly scopes: readonly string[]
}

/** Frozen basic account identity returned by fetchIdentity using a delegated access token.
 * Optional email fields are included only when Fluxer supplies them, not synthesized from requested scopes
 *
 * @category OAuth
 */
export interface OAuthIdentity {
    /** Decimal account ID, Fluxer's id field. Fluxer's sub field is not kept, because Fluxer sets it to the same
     * account ID. A GET of /oauth2/userinfo sent with the access token as Bearer authorization returns both. The raw
     * client.rest.request method cannot send it, because it uses the bot token
     */
    readonly id: string
    /** Account username */
    readonly username: string
    /** Provider discriminator string, preserved without numeric conversion */
    readonly discriminator: string
    /** Account-wide display name, or null when absent. The display.name helper reads it. Fluxer names it global_name */
    readonly displayName: string | null
    /** Avatar hash, or null when the account has no avatar */
    readonly avatar: string | null
    /** Email address when supplied, null when explicitly absent, or an omitted field when not returned */
    readonly email?: string | null
    /** Provider verification flag when supplied, null when unspecified, or an omitted field when not returned */
    readonly verified?: boolean | null
    /** Public account flags, such as badges, absent when Fluxer omits them. Unrecognized 32-bit values are kept */
    readonly flags?: number
    /** Dominant avatar color, for a fallback while the avatar loads, or null when unset. Fluxer names it avatar_color */
    readonly avatarColor: number | null
    /** Whether Fluxer identifies this account as a bot. Fluxer names it bot */
    readonly isBot: boolean
    /** Whether Fluxer identifies this account as a system user. Fluxer names it system */
    readonly isSystem: boolean
}

/** Frozen description of the authorization behind a delegated access token, returned by fetchAuthorization.
 * Fluxer reads it from the token alone, so any scope works, and it includes the user only when the token has the
 * identify scope
 *
 * @category OAuth
 */
export interface OAuthAuthorization {
    /** The application the user authorized */
    readonly application: {
        /** Decimal application ID */
        readonly id: string
        /** Application name */
        readonly name: string
        /** Icon hash from the application's bot avatar, or null when absent */
        readonly icon: string | null
        /** Description from the application's bot bio, or null when absent */
        readonly description: string | null
        /** Whether anyone can add the application's bot to a community */
        readonly botPublic: boolean
        /** Whether adding the bot requires the full authorization-code flow */
        readonly botRequireCodeGrant: boolean
    }
    /** Scopes granted to the token, as Fluxer lists them */
    readonly scopes: readonly string[]
    /** When the access token expires, as an ISO 8601 timestamp. Fluxer names it expires */
    readonly expiresAt: string
    /** The authorizing user, present only when the token has the identify scope. Email fields also need the email scope */
    readonly user?: OAuthIdentity
}

/**
 * Frozen account snapshot returned by OAuthClient.fetchUser from GET /users/@me. It extends User with the only other
 * fields whose real values Fluxer sends for an access token: The profile, the premium type and, with the email scope,
 * the email fields.
 * No scope unlocks the remaining SelfUser fields, such as mfaEnabled, nsfwAllowed, premiumSince or isStaff. Fluxer
 * leaves them out or sends the same placeholder for every account, so this type does not have them
 *
 * @category OAuth
 */
export interface OAuthUser extends User {
    /** Email address, or null when the token lacks the email scope or the account has no address. The two cases look the
     * same here, and the scopes from OAuthClient.fetchAuthorization tell them apart
     */
    readonly email: string | null
    /** Whether the email address is confirmed. Absent whenever email is null, because Fluxer sends false for every
     * account when the token lacks the email scope
     */
    readonly verified?: boolean
    /** Account biography text, or null when unset */
    readonly bio: string | null
    /** Preferred pronouns, or null when unset */
    readonly pronouns: string | null
    /** Packed accent color integer, or null when unset */
    readonly accentColor: number | null
    /** Profile banner hash, or null when unset or when the account's plan does not include a banner */
    readonly banner: string | null
    /** Color taken from the profile banner as a packed integer, or null when unset */
    readonly bannerColor: number | null
    /** Active premium type from UserPremiumTypes, with 0 for an account without premium. Null means unknown, when an
     * older server withholds the type or Fluxer sends one this SDK version does not know
     */
    readonly premiumType: UserPremiumType | null
}

/**
 * One connection returned by fetchConnections with the connections scope, as an immutable value
 *
 * @category OAuth
 */
export type OAuthConnection = UserConnection

/** Token-check result when Fluxer does not report the credential as active for this application.
 * This does not distinguish an unknown, expired or revoked token from a token issued to another client
 *
 * @category OAuth
 */
export interface OAuthInactiveIntrospection {
    /** Fluxer did not report this token as active for this application */
    readonly active: false
}

/** Token-check result when Fluxer reports this application's access or refresh token as active.
 * Inspect tokenType before using optional access-token expiry data
 *
 * @category OAuth
 */
export interface OAuthActiveIntrospection {
    /** Fluxer reported this token as active at the time of the request, not guaranteed for later use */
    readonly active: true
    /** Decimal ID of the application to which the token belongs */
    readonly clientId: string
    /** Subject account ID when Fluxer includes one. Its absence does not make an otherwise active access token inactive.
     * Fluxer names it sub
     */
    readonly subjectId?: string
    /** Whether the inspected credential is an access token or refresh token */
    readonly tokenType: "Bearer" | "refresh_token"
    /** Granted scopes parsed from Fluxer's space-separated response, with no authorization decision or retention */
    readonly scopes: readonly string[]
    /** Provider-reported Unix seconds when this token was issued. Fluxer names it iat */
    readonly issuedAtUnixSeconds: number
    /** Provider-reported Unix seconds for an access token. Refresh-token results omit this field.
     * Fluxer names it exp
     */
    readonly expiresAtUnixSeconds?: number
}

/** Result of introspect, which explicitly asks Fluxer whether a token is active for this application.
 * An inactive result does not explain why the token is inactive or prove it was revoked
 *
 * @category OAuth
 */
export type OAuthIntrospection = OAuthInactiveIntrospection | OAuthActiveIntrospection

/**
 * One delegated REST request sent with a user's OAuth access token through an OAuthClient.
 * Bearer access tokens must contain 1 through 4,096 printable ASCII characters without spaces.
 * The path is relative to the instance's discovered /v1 API base, and the client attaches Authorization: Bearer
 * automatically without retaining the access token
 *
 * @category OAuth
 */
export interface OAuthRequestInput {
    /** HTTP method. Only POST, PUT, PATCH and DELETE may carry a JSON body */
    readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
    /** API path after /v1, such as /users/@me, of at most 2,048 characters. It must start with one slash and contain
     * only URL path characters with valid percent escapes, without empty, dot or dot-dot segments, encoded slashes, a
     * query, a fragment or a /v1 prefix. Token-authenticated webhook routes are rejected
     */
    readonly path: string
    /** Query parameters appended to the path in insertion order. Undefined values are omitted, numbers must be finite,
     * and booleans are sent as true or false. An array sends its name once per item in order, and the encoded query may
     * contain at most 8,192 characters
     */
    readonly query?: Readonly<
        Record<string, string | number | boolean | readonly (string | number | boolean)[] | undefined>
    >
    /** JSON-serializable body for POST, PUT, PATCH or DELETE. Omitted or undefined sends no body, and GET rejects a body */
    readonly body?: unknown
    /** Additional HTTP request headers. Reserved headers (Authorization, Proxy-Authorization, Cookie, Host,
     * Content-Length, Transfer-Encoding, Connection and Upgrade) are rejected, and Content-Type is rejected when body
     * is provided. Header names must be unique case-insensitively. Values may contain tabs and bytes in the ranges
     * 0x20 through 0x7E and 0x80 through 0xFF
     */
    readonly headers?: Readonly<Record<string, string>>
}

/**
 * One accepted 2xx response from OAuthClient.request.
 * The object and its headers map are frozen. Empty responses return undefined as body, JSON responses are parsed, and
 * text/* responses return UTF-8 text
 *
 * @category OAuth
 */
export interface OAuthRequestResponse<T = unknown> {
    /** Accepted 2xx HTTP status code */
    readonly status: number
    /** Response headers with lower-case names. Repeated headers are joined with a comma and space as fetch does */
    readonly headers: Readonly<Record<string, string>>
    /** Parsed JSON value, UTF-8 text for text/* responses, or undefined for an empty response.
     * The type parameter is not checked at runtime, so decode the value before trusting its shape
     */
    readonly body: T
}

/**
 * A route that OAuthClient.call checks at compile time, written as its method and path template, such as
 * `GET /users/@me`. Lists every route in Fluxer's pinned API description that accepts an OAuth2 user access token
 *
 * @category OAuth
 */
export type OAuthRestRoute = keyof OAuthRestRoutes

/**
 * The route-specific fields of an OAuthClient.call for one route, with Fluxer's official parameter and query names
 *
 * @category OAuth
 */
export type OAuthRestRouteInput<R extends OAuthRestRoute> = OAuthRestRoutes[R]["input"]

/**
 * The parsed JSON response type of an OAuthClient.call for one route, from Fluxer's API description and not checked at
 * runtime
 *
 * @category OAuth
 */
export type OAuthRestRouteResponse<R extends OAuthRestRoute> = OAuthRestRoutes[R]["response"]

/**
 * Route-specific fields and optional extra HTTP headers accepted by OAuthClient.call
 *
 * @category OAuth
 */
export type OAuthCallInput<R extends OAuthRestRoute> = OAuthRestRouteInput<R> & {
    /** Additional HTTP request headers, subject to the same restrictions as OAuthRequestInput.headers */
    readonly headers?: Readonly<Record<string, string>>
}

/**
 * Arguments after the route in OAuthClient.call. Both input and options may be omitted when the route requires no field
 *
 * @category OAuth
 */
export type OAuthCallArguments<R extends OAuthRestRoute, O = RequestOptions> =
    {} extends OAuthRestRouteInput<R>
        ? [input?: OAuthCallInput<R>, options?: O]
        : [input: OAuthCallInput<R>, options?: O]

/**
 * Public OAuth call identified by operation-error metadata
 *
 * @category Errors
 */
export type OAuthOperation =
    | "oauth.authorizationUrl"
    | "oauth.exchangeCode"
    | "oauth.refresh"
    | "oauth.revoke"
    | "oauth.fetchIdentity"
    | "oauth.fetchUser"
    | "oauth.fetchAuthorization"
    | "oauth.fetchGuilds"
    | "oauth.fetchGuild"
    | "oauth.fetchGuildRoles"
    | "oauth.fetchConnections"
    | "oauth.introspect"
    | "oauth.request"

/** Calls that send the user's access token. The others authenticate with the application's client ID and secret */
const userTokenOperations: ReadonlySet<OAuthOperation> = new Set<OAuthOperation>([
    "oauth.fetchIdentity",
    "oauth.fetchUser",
    "oauth.fetchAuthorization",
    "oauth.fetchGuilds",
    "oauth.fetchGuild",
    "oauth.fetchGuildRoles",
    "oauth.fetchConnections",
    "oauth.request",
])

/** @internal The credential an OAuth call sent, for its rejection hint and log record */
export const oauthCredential = (operation: OAuthOperation, oauthError: string | null): RequestCredential =>
    oauthError !== "invalid_client" && userTokenOperations.has(operation) ? "oauthUser" : "oauthClient"

/** An OAuth call failed an input check, reached a local capacity limit, or failed during its request or response.
 * A deadline expiry is also reported here.
 * Inspect outcome before deciding whether to retry a code exchange, refresh or revocation.
 * The SDK does not retry these operations automatically.
 * Failures of fetchIdentity, fetchUser, fetchAuthorization, fetchGuilds, fetchGuild, fetchGuildRoles,
 * fetchConnections and introspect set details.read for errors.isRetryable and do not imply a token change.
 * SDK-reported discovery and transport failures retain sanitized causes with safe transport codes when available.
 * Only reviewed error classifications are retained, not bodies, provider descriptions or credentials
 *
 * @category Errors
 */
export class OAuthOperationError extends FluxerlyError {
    /** Discriminator for narrowing this expected failure in either entry point */
    readonly _tag = "OAuthOperationError"
    /** OAuth call that failed */
    readonly operation: OAuthOperation
    /** Input validation, full local capacity, HTTP rejection, network failure, invalid response, deadline expiry or HTTP 429 */
    readonly reason: "input" | "busy" | "rejected" | "network" | "response" | "timeout" | "rateLimit"
    /** Whether the request may have reached Fluxer, described by {@link OperationOutcome}.
     * An unknown token-changing request may have taken effect, so retrying can consume or invalidate credentials again.
     * Read calls cannot change tokens, even when their request outcome is unknown
     */
    readonly outcome: "notDispatched" | "rejected" | "unknown"
    /** HTTP status when received, otherwise null */
    readonly status: number | null
    /** Numeric Retry-After duration in milliseconds for a 429 response, or null when unavailable */
    readonly retryAfterMs: number | null
    /** Recognized RFC OAuth error code, otherwise null */
    readonly oauthError: string | null
    /** Safe local validation facts when the SDK can identify a failed input rule, otherwise null */
    readonly inputValidation: InputValidationDetail | null
    /** Reviewed Fluxer HTTP error detail when the response uses the normal Fluxer envelope, otherwise null */
    readonly apiError: ApiErrorDetail | null
    /** Create the failure from an options object, with an optional underlying cause */
    constructor(options: {
        readonly operation: OAuthOperation
        readonly reason: "input" | "busy" | "rejected" | "network" | "response" | "timeout" | "rateLimit"
        readonly outcome: "notDispatched" | "rejected" | "unknown"
        readonly status?: number | null | undefined
        readonly retryAfterMs?: number | null | undefined
        readonly oauthError?: string | null | undefined
        readonly inputValidation?: InputValidationDetail | null | undefined
        readonly apiError?: ApiErrorDetail | null | undefined
        /**
         * Fluxer error code that this SDK version does not recognize, recorded as details.providerCode and named in the
         * message. Ignored when apiError is present or the code does not have the shape of a Fluxer code
         */
        readonly providerCode?: string | null | undefined
        /**
         * For reason response, the response field path that failed, such as expires_in. Recorded as
         * details.responseField and named in the message, never with its value. Defaults to null
         */
        readonly responseField?: string | null | undefined
        /**
         * Whether the failed request only read data, so even an unknown outcome cannot have changed remote state.
         * Defaults to true for read-only OAuth operations and false otherwise
         */
        readonly read?: boolean | undefined
        readonly cause?: unknown
    }) {
        const operation = options.operation
        const reason = options.reason
        const outcome = options.outcome
        const status = options.status ?? null
        const retryAfterMs = options.retryAfterMs ?? null
        const oauthError = options.oauthError ?? null
        const inputValidation = options.inputValidation ?? null
        const apiError = options.apiError ?? null
        const providerCode = safeProviderCode(apiError, options.providerCode ?? null)
        const responseField = safeResponseField(options.responseField ?? null)
        const read =
            options.read ??
            (operation === "oauth.fetchIdentity" ||
                operation === "oauth.fetchUser" ||
                operation === "oauth.fetchAuthorization" ||
                operation === "oauth.fetchGuilds" ||
                operation === "oauth.fetchGuild" ||
                operation === "oauth.fetchGuildRoles" ||
                operation === "oauth.fetchConnections" ||
                operation === "oauth.introspect")
        super(
            operationErrorMessage({
                subject: "OAuth",
                operation,
                reason,
                outcome,
                status,
                apiError,
                inputExplanation:
                    oauthError === null
                        ? (inputValidation?.explanation ?? null)
                        : `Fluxer returned the OAuth error ${oauthError}`,
                retryAfterMs,
                facts: { providerCode, responseField, read },
            }),
            {
                code: `oauth.${reason}`,
                hint: operationFailureHint({
                    reason,
                    outcome,
                    status,
                    retryAfterMs,
                    apiError,
                    inputPath: inputValidation?.path ?? null,
                    oauthError,
                    credential: oauthCredential(operation, oauthError),
                    read,
                }),
                cause: options.cause,
                details: operationDetails({
                    operation,
                    reason,
                    outcome,
                    status,
                    retryAfterMs,
                    oauthError,
                    apiError: apiError?.providerCode,
                    apiCode: apiError?.code,
                    providerCode,
                    responseField,
                    inputPath: inputValidation?.path,
                    inputConstraint: inputValidation?.constraint,
                    read,
                }),
            },
        )
        this.operation = operation
        this.reason = reason
        this.outcome = outcome
        this.status = status
        this.retryAfterMs = retryAfterMs
        this.oauthError = oauthError
        this.apiError = apiError
        this.name = this._tag
        this.inputValidation = freezeInputValidationDetail(inputValidation)
    }
}

/** Expected OAuth failures shared by both entry points.
 * Default-API calls add CancelledError, while native interruption remains in the Effect cause
 *
 * @category Errors
 */
export type OAuthOperationFailure = OAuthOperationError | ClientClosedError

/** A PKCE secret and its public hash challenge, used to prove that the code exchange belongs to the authorization request.
 * The application owns these values, and the SDK does not retain them
 *
 * @category OAuth
 */
export interface OAuthPkce {
    /** Secret to retain for exchangeCode, not to publish in the consent URL or logs */
    readonly verifier: string
    /** Public S256 challenge to pass to authorizationUrl */
    readonly challenge: string
}

const base64UrlAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

function bytesToBase64Url(bytes: Uint8Array): string {
    let output = ""
    let index = 0
    for (; index + 2 < bytes.length; index += 3) {
        const chunk = (bytes[index]! << 16) | (bytes[index + 1]! << 8) | bytes[index + 2]!
        output +=
            base64UrlAlphabet[(chunk >>> 18) & 63]! +
            base64UrlAlphabet[(chunk >>> 12) & 63]! +
            base64UrlAlphabet[(chunk >>> 6) & 63]! +
            base64UrlAlphabet[chunk & 63]!
    }
    const remaining = bytes.length - index
    if (remaining === 1) {
        const b0 = bytes[index]!
        output += base64UrlAlphabet[b0 >>> 2]! + base64UrlAlphabet[(b0 & 3) << 4]!
    } else if (remaining === 2) {
        const b0 = bytes[index]!
        const b1 = bytes[index + 1]!
        output +=
            base64UrlAlphabet[b0 >>> 2]! +
            base64UrlAlphabet[((b0 & 3) << 4) | (b1 >>> 4)]! +
            base64UrlAlphabet[(b1 & 15) << 2]!
    }
    return output
}

const sha256RoundConstants = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
    0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
    0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
    0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
    0xc67178f2,
])

/** Zero-dependency synchronous FIPS 180-4 SHA-256 over UTF-8 bytes so PKCE stays synchronous across Node and edge runtimes */
function sha256(bytes: Uint8Array): Uint8Array {
    const length = bytes.length
    const paddedLength = Math.floor((length + 9 + 63) / 64) * 64
    const padded = new Uint8Array(paddedLength)
    padded.set(bytes)
    padded[length] = 0x80
    const view = new DataView(padded.buffer)
    const bitLength = length * 8
    view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x1_0000_0000), false)
    view.setUint32(paddedLength - 4, bitLength >>> 0, false)

    let h0 = 0x6a09e667
    let h1 = 0xbb67ae85
    let h2 = 0x3c6ef372
    let h3 = 0xa54ff53a
    let h4 = 0x510e527f
    let h5 = 0x9b05688c
    let h6 = 0x1f83d9ab
    let h7 = 0x5be0cd19

    const w = new Uint32Array(64)
    for (let offset = 0; offset < paddedLength; offset += 64) {
        for (let index = 0; index < 16; index += 1) w[index] = view.getUint32(offset + index * 4, false)
        for (let index = 16; index < 64; index += 1) {
            const w15 = w[index - 15]!
            const w2 = w[index - 2]!
            const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)
            const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)
            w[index] = (w[index - 16]! + s0 + w[index - 7]! + s1) >>> 0
        }
        let a = h0
        let b = h1
        let c = h2
        let d = h3
        let e = h4
        let f = h5
        let g = h6
        let h = h7
        for (let index = 0; index < 64; index += 1) {
            const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
            const ch = (e & f) ^ (~e & g)
            const temp1 = (h + s1 + ch + sha256RoundConstants[index]! + w[index]!) >>> 0
            const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
            const maj = (a & b) ^ (a & c) ^ (b & c)
            const temp2 = (s0 + maj) >>> 0
            h = g
            g = f
            f = e
            e = (d + temp1) >>> 0
            d = c
            c = b
            b = a
            a = (temp1 + temp2) >>> 0
        }
        h0 = (h0 + a) >>> 0
        h1 = (h1 + b) >>> 0
        h2 = (h2 + c) >>> 0
        h3 = (h3 + d) >>> 0
        h4 = (h4 + e) >>> 0
        h5 = (h5 + f) >>> 0
        h6 = (h6 + g) >>> 0
        h7 = (h7 + h) >>> 0
    }
    const digest = new Uint8Array(32)
    const out = new DataView(digest.buffer)
    out.setUint32(0, h0, false)
    out.setUint32(4, h1, false)
    out.setUint32(8, h2, false)
    out.setUint32(12, h3, false)
    out.setUint32(16, h4, false)
    out.setUint32(20, h5, false)
    out.setUint32(24, h6, false)
    out.setUint32(28, h7, false)
    return digest
}

function randomBase64Url(byteCount: number): string {
    const bytes = new Uint8Array(byteCount)
    globalThis.crypto.getRandomValues(bytes)
    return bytesToBase64Url(bytes)
}

/** Generate a random PKCE verifier and its SHA-256 base64url challenge for one authorization request.
 * Both entry points expose it as oauth.createPkce
 *
 * @category OAuth
 */
export function createPkce(): OAuthPkce {
    const verifier = randomBase64Url(32)
    const challenge = bytesToBase64Url(sha256(new TextEncoder().encode(verifier)))
    return Object.freeze({ verifier, challenge })
}

/** Generate an unpredictable 256-bit base64url OAuth state string for CSRF correlation.
 * Both entry points expose it as oauth.createState
 *
 * @category OAuth
 */
export function createState(): string {
    return randomBase64Url(32)
}
