/// <reference lib="esnext.disposable" preserve="true" />
import type { Guild, GuildListQuery, GuildListSummary, GuildRole } from "#sdk/guilds"
import * as Effect from "effect/Effect"
import * as Scope from "effect/Scope"
import { ResultAsync } from "neverthrow"
import { suspendInput } from "#sdk/internal/defects"
import {
    createPkce,
    createState,
    type OAuthPkce,
    type OAuthAuthorizationInput,
    type OAuthAuthorization,
    type OAuthCallArguments,
    type OAuthCallInput,
    type OAuthConnection,
    type OAuthCodeExchangeInput,
    type OAuthConfig,
    type OAuthIdentity,
    type OAuthIntrospection,
    type OAuthOperationFailure,
    type OAuthRequestInput,
    type OAuthRequestResponse,
    type OAuthRestRoute,
    type OAuthRestRouteResponse,
    type OAuthTokens,
    type OAuthUser,
} from "#sdk/oauth"
import { makeOAuthOwner } from "#sdk/internal/oauth"
import { CancelledError, ConfigurationError } from "#sdk/errors"
import { executeOperation, fromExit, runShutdown } from "#sdk/internal/binding/execute"
import type { RequestOptions } from "./options.js"

function oauthOwnerOptions(options: RequestOptions | undefined) {
    if (Array.isArray(options)) return options
    if (typeof options !== "object" || options === null || !("signal" in options)) return options
    const { signal: _signal, ...ownerOptions } = options
    return ownerOptions
}

/**
 * Use a standalone OAuth client to exchange authorization codes, refresh or revoke tokens, and read delegated user data.
 * This confidential client requires a server-held client secret, not a bot token.
 * It does not open a browser, handle callbacks, compare state, store tokens or run a gateway.
 * The application owns those steps and coordinates refreshes
 *
 * The fetchUser, fetchGuilds, fetchGuild, fetchGuildRoles and fetchConnections methods read delegated user,
 * community, role and connection data. Use call for typed OAuth-capable routes or request to call additional
 * delegated Fluxer API routes with the user's access token, because client.rest.request always sends the bot token
 *
 * @remarks
 * The secret is copied until shutdown.
 * Calls start immediately and return ResultAsync.
 * At most eight operations run at once.
 * While eight are running, another operation fails at once with OAuthOperationError reason busy instead of waiting.
 * The timeoutMs option defaults to 30,000 for discovery and the operation, with request cleanup awaited afterward.
 * Malformed options fail with a local input error before discovery.
 * Responses are capped at 1 MiB and requests are never retried automatically.
 * Discovery throttling returns OAuthOperationError with reason rateLimit, outcome notDispatched, status 429 and the server's retryAfterMs when available
 *
 * Expected failures return Err.
 * A throw while reading input or option properties rejects with SdkDefect code application.defect and the thrown value
 * as its cause, and unexpected cleanup failures reject with SdkDefect.
 * It keeps the original cleanup failure, never response text, and its message and toJSON mask credential patterns
 *
 * @category OAuth
 */
export interface OAuthClient extends AsyncDisposable {
    /**
     * Build an authorization URL for the selected instance using its discovered web application URL, including its path.
     * Supply the redirect URI, scopes, caller-generated state and S256 PKCE challenge, which binds the callback code to the private verifier.
     * The application must retain state correlation and the PKCE verifier.
     * Bot community and permission parameters are consent hints, not proof of installation or authorization.
     * This returns the URL without opening it.
     * Fluxer's consent page currently ignores prompt, so users always see the consent screen.
     * Network failures retain only sanitized transport facts in cause
     */
    authorizationUrl(
        input: OAuthAuthorizationInput,
        options?: RequestOptions,
    ): ResultAsync<string, OAuthOperationFailure | CancelledError | ConfigurationError>
    /**
     * Exchange the code from an authorization callback for access and refresh tokens.
     * Supply the matching redirect URI and PKCE verifier.
     * The application must store the returned tokens.
     * After dispatch, cancellation or a lost response cannot tell whether Fluxer consumed the one-use code.
     * Do not retry that exchange when its outcome is unknown.
     * Network failures retain only sanitized transport facts in cause
     */
    exchangeCode(
        input: OAuthCodeExchangeInput,
        options?: RequestOptions,
    ): ResultAsync<OAuthTokens, OAuthOperationFailure | CancelledError | ConfigurationError>
    /**
     * Exchange a refresh token for a new access and refresh token pair.
     * Form tokens must contain 1–256 well-formed UTF-16 units without surrounding whitespace, U+000C or U+202E.
     * Invalid values fail locally rather than being normalized, and this also applies to revoke and introspect tokens.
     * Fluxer rotates refresh tokens.
     * The application must coordinate refreshes and atomically replace both stored tokens after success, so it never stores a mixed pair.
     * A refresh with an unknown outcome must not be retried, because it may have rotated the token.
     * Network failures retain only sanitized transport facts in cause
     */
    refresh(
        refreshToken: string,
        options?: RequestOptions,
    ): ResultAsync<OAuthTokens, OAuthOperationFailure | CancelledError | ConfigurationError>
    /**
     * Revoke the supplied token and every access and refresh token for the same user and application.
     * Other sessions for that user and application stop working too.
     * The token and hint are captured once when execution starts, then validated and transmitted from that snapshot.
     * A lost response can still mean the tokens were revoked.
     * Network failures retain only sanitized transport facts in cause
     */
    revoke(
        input: {
            /** Access or refresh token to invalidate. Keep this secret out of logs */
            readonly token: string
            /** Identify the token as an access token or a refresh token when the kind is known.
             * When omitted, the request asks Fluxer to check refresh tokens first, then access tokens.
             * Fluxer does not find a refresh token sent with the access_token hint
             */
            readonly tokenTypeHint?: "access_token" | "refresh_token"
        },
        options?: RequestOptions,
    ): ResultAsync<void, OAuthOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch the delegated user's identity with an access token granted the identify scope.
     * Additional identity fields depend on the token's scopes.
     * The access token is not retained by this client.
     * Failures identify a read in details.read, so errors.isRetryable can classify transient failures without implying a token change.
     * Requests are not retried automatically, and network causes retain only sanitized transport facts
     */
    fetchIdentity(
        accessToken: string,
        options?: RequestOptions,
    ): ResultAsync<OAuthIdentity, OAuthOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch the delegated user's account from `GET /users/@me` with an access token granted the identify scope.
     * The result holds the public user, the profile and the premium type. With the email scope it also holds the email
     * address and whether it is confirmed, and without it email is null and verified is absent.
     * Fluxer never shares other private account fields with an access token, whatever its scopes.
     * The access token is not retained by this client.
     * Failures identify a read in details.read for errors.isRetryable. Requests are not retried automatically,
     * and network causes retain only sanitized transport facts
     */
    fetchUser(
        accessToken: string,
        options?: RequestOptions,
    ): ResultAsync<OAuthUser, OAuthOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch what the delegated user authorized with an access token: The application, the granted scopes, when the
     * token expires and, with the identify scope, the user.
     * Any valid access token works, so this checks a stored token without the client secret that introspect needs.
     * Fluxer answers a rejected, expired or revoked token with reason rejected and HTTP 401.
     * Failures identify a read in details.read for errors.isRetryable. Requests are not retried automatically,
     * and network causes retain only sanitized transport facts
     */
    fetchAuthorization(
        accessToken: string,
        options?: RequestOptions,
    ): ResultAsync<OAuthAuthorization, OAuthOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch one bounded page of the delegated user's community memberships.
     * Use an access token with Fluxer's guilds scope.
     * Optionally supply pagination settings in GuildListQuery, where limit defaults to 200 and accepts 1–200, and when both before and after are set, Fluxer uses after and ignores before.
     * This uses bearer authentication with the supplied access token, never the bot token.
     * Failures identify a read in details.read for errors.isRetryable. Requests are not retried automatically,
     * and network causes retain only sanitized transport facts
     */
    fetchGuilds(
        accessToken: string,
        query?: GuildListQuery,
        options?: RequestOptions,
    ): ResultAsync<readonly GuildListSummary[], OAuthOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch one community snapshot from `GET /guilds/{guild_id}` with a guilds-scoped access token.
     * The guildId argument must be a decimal ID string.
     * Failures identify a read in details.read for errors.isRetryable. Requests are not retried automatically,
     * and network causes retain only sanitized transport facts
     */
    fetchGuild(
        accessToken: string,
        guildId: string,
        options?: RequestOptions,
    ): ResultAsync<Guild, OAuthOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch a community's role list from `GET /guilds/{guild_id}/roles` with a guilds-scoped access token.
     * The guildId argument must be a decimal ID string.
     * Failures identify a read in details.read for errors.isRetryable. Requests are not retried automatically,
     * and network causes retain only sanitized transport facts
     */
    fetchGuildRoles(
        accessToken: string,
        guildId: string,
        options?: RequestOptions,
    ): ResultAsync<readonly GuildRole[], OAuthOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch the delegated user's full connections list with a connections-scoped access token.
     * The client neither creates, verifies, reorders nor retains those connections.
     * Failures identify a read in details.read for errors.isRetryable. Requests are not retried automatically,
     * and network causes retain only sanitized transport facts
     */
    fetchConnections(
        accessToken: string,
        options?: RequestOptions,
    ): ResultAsync<readonly OAuthConnection[], OAuthOperationFailure | CancelledError | ConfigurationError>
    /**
     * Inspect an access or refresh token using this client's ID and secret through HTTP Basic authentication.
     * An inactive result does not explain expiry or revocation, prove token ownership or establish whether it ever existed.
     * Failures identify a read in details.read for errors.isRetryable. Requests are not retried automatically,
     * and network causes retain only sanitized transport facts
     */
    introspect(
        token: string,
        options?: RequestOptions,
    ): ResultAsync<OAuthIntrospection, OAuthOperationFailure | CancelledError | ConfigurationError>
    /**
     * Send one delegated REST request to this instance's Fluxer API using the supplied user access token as Bearer
     * authorization, without retaining or logging the token.
     * Reuses this OAuth client's instance discovery, concurrency limit of eight, 30,000 ms default timeout and 1 MiB
     * response cap.
     * Validates the relative path, query, JSON body and headers locally before sending, rejecting reserved headers and
     * token-authenticated webhook paths.
     * Accepted 2xx responses return a frozen status, lower-case headers map and parsed JSON, UTF-8 text or undefined
     * body.
     * Failures of GET requests mark details.read for errors.isRetryable, while write failures mark unknown outcomes
     * where Fluxer may have applied the change. Requests are not retried automatically, and network causes retain only
     * sanitized transport facts
     */
    request<T = unknown>(
        accessToken: string,
        input: OAuthRequestInput,
        options?: RequestOptions,
    ): ResultAsync<OAuthRequestResponse<T>, OAuthOperationFailure | CancelledError | ConfigurationError>
    /**
     * Call one compile-time checked OAuth2 API route from OAuthRestRoutes using the supplied user access token as
     * Bearer authorization, without retaining or logging the token.
     * Path parameters are percent-encoded into the route template and the request delegates to the same validation,
     * discovery, concurrency limit, timeout, observation and 1 MiB response cap as request.
     * The response body type comes from Fluxer's pinned API description and is not validated at runtime
     */
    call<R extends OAuthRestRoute>(
        accessToken: string,
        route: R,
        ...args: OAuthCallArguments<R, RequestOptions>
    ): ResultAsync<
        OAuthRequestResponse<OAuthRestRouteResponse<R>>,
        OAuthOperationFailure | CancelledError | ConfigurationError
    >
    /**
     * Permanently stop OAuth work, reject new work, release the client's copied secret and abort active requests.
     * Shutdown waits for fetch and response-reader cleanup.
     * A response-cleanup failure in an active operation fails that operation, while shutdown waits for it and may itself succeed.
     * A failure in shutdown's own discovery cleanup fails shutdown
     *
     * @remarks
     * Those cleanup failures reject with SdkDefect
     */
    shutdown(): ResultAsync<void, never>
    /**
     * Shut down this client and wait for cleanup, as `await using` does on Node.js 24 and newer.
     * Unexpected cleanup failures reject with SdkDefect, as shutdown does
     */
    [Symbol.asyncDispose](): Promise<void>
}

/**
 * Create confidential OAuth clients and generate PKCE and state values for authorization-code flows.
 * Use these helpers on a trusted server where the client secret is not exposed to a browser
 *
 * @remarks
 * The application handles browser navigation, callbacks, state correlation, consent and token storage.
 * It also decides installation policy and coordinates refreshes.
 * The create method returns the client synchronously without making a request, and throws ConfigurationError for invalid settings.
 * The createPkce method returns a new verifier and S256 challenge for the same authorization flow, and createState
 * returns a fresh 256-bit base64url state string for CSRF correlation.
 * PKCE links authorization to the code exchange using a private random verifier and its public SHA-256 hash challenge.
 * Keep the verifier private and send only the challenge to authorizationUrl
 *
 * @example
 * ```ts
 * import { oauth, OAuthScopes } from "@neontechspace/fluxerly"
 *
 * export async function oauthExample(clientId: string, clientSecret: string, redirectUri: string, state: string) {
 *     const client = oauth.create({ clientId, clientSecret })
 *     try {
 *         const pkce = oauth.createPkce()
 *         const authorization = await client.authorizationUrl({
 *             redirectUri,
 *             scopes: [OAuthScopes.Identify, OAuthScopes.Bot],
 *             state,
 *             codeChallenge: pkce.challenge,
 *             guildId: "456",
 *             permissions: 0n,
 *         })
 *         // Store the verifier with the matching state in a one-use server record before redirecting the browser.
 *         // Use it to exchange the callback code, and keep it out of browser responses and logs
 *         return authorization.map((url) => ({ url, codeVerifier: pkce.verifier }))
 *     } finally {
 *         await client.shutdown()
 *     }
 * }
 * ```
 *
 * @category OAuth
 */
export const oauth: Readonly<{
    /**
     * Create a standalone OAuth client with a clientId and server-held clientSecret.
     * Creation checks configuration synchronously without requests and copies the secret until shutdown.
     * Invalid settings throw ConfigurationError.
     * Unexpected creation failures throw SdkDefect with operation oauth.create and without configuration details.
     * A throwing configuration getter uses code application.defect with the thrown value as its cause
     */
    create(config: OAuthConfig): OAuthClient
    /**
     * Generate a private verifier and matching S256 challenge for one authorization-code flow.
     * Send challenge to authorizationUrl and keep verifier privately for exchangeCode.
     * This synchronous helper returns the values immediately, without a request or token storage.
     * It does not generate or verify the callback's state value
     */
    createPkce: () => OAuthPkce
    /**
     * Generate an unpredictable 256-bit base64url state string for one authorization-code flow.
     * Pass the returned 43-character value to authorizationUrl, store it with the user session and verify it when the
     * callback arrives.
     * This synchronous helper returns immediately without a request or storage
     */
    createState: () => string
}> = Object.freeze({
    create(config: OAuthConfig): OAuthClient {
        const scope = Scope.makeUnsafe()
        const created = fromExit(Effect.runSyncExit(makeOAuthOwner(config, scope)), "oauth.create")
        if (created.isErr()) throw created.error
        const owner = created.value
        const shutdown = () => runShutdown(owner.shutdown())
        return Object.freeze({
            authorizationUrl: (input: OAuthAuthorizationInput, options?: RequestOptions) =>
                executeOperation(
                    suspendInput(() => owner.authorizationUrl(input, oauthOwnerOptions(options))),
                    "oauth.authorizationUrl",
                    options,
                ),
            exchangeCode: (input: OAuthCodeExchangeInput, options?: RequestOptions) =>
                executeOperation(
                    suspendInput(() => owner.exchangeCode(input, oauthOwnerOptions(options))),
                    "oauth.exchangeCode",
                    options,
                ),
            refresh: (refreshToken: string, options?: RequestOptions) =>
                executeOperation(
                    suspendInput(() => owner.refresh(refreshToken, oauthOwnerOptions(options))),
                    "oauth.refresh",
                    options,
                ),
            revoke: (
                input: { readonly token: string; readonly tokenTypeHint?: "access_token" | "refresh_token" },
                options?: RequestOptions,
            ) =>
                executeOperation(
                    suspendInput(() => owner.revoke(input, oauthOwnerOptions(options))),
                    "oauth.revoke",
                    options,
                ),
            fetchIdentity: (accessToken: string, options?: RequestOptions) =>
                executeOperation(
                    suspendInput(() => owner.fetchIdentity(accessToken, oauthOwnerOptions(options))),
                    "oauth.fetchIdentity",
                    options,
                ),
            fetchUser: (accessToken: string, options?: RequestOptions) =>
                executeOperation(
                    suspendInput(() => owner.fetchUser(accessToken, oauthOwnerOptions(options))),
                    "oauth.fetchUser",
                    options,
                ),
            fetchAuthorization: (accessToken: string, options?: RequestOptions) =>
                executeOperation(
                    suspendInput(() => owner.fetchAuthorization(accessToken, oauthOwnerOptions(options))),
                    "oauth.fetchAuthorization",
                    options,
                ),
            fetchGuilds: (accessToken: string, query?: GuildListQuery, options?: RequestOptions) =>
                executeOperation(
                    suspendInput(() => owner.fetchGuilds(accessToken, query, oauthOwnerOptions(options))),
                    "oauth.fetchGuilds",
                    options,
                ),
            fetchGuild: (accessToken: string, guildId: string, options?: RequestOptions) =>
                executeOperation(
                    suspendInput(() => owner.fetchGuild(accessToken, guildId, oauthOwnerOptions(options))),
                    "oauth.fetchGuild",
                    options,
                ),
            fetchGuildRoles: (accessToken: string, guildId: string, options?: RequestOptions) =>
                executeOperation(
                    suspendInput(() => owner.fetchGuildRoles(accessToken, guildId, oauthOwnerOptions(options))),
                    "oauth.fetchGuildRoles",
                    options,
                ),
            fetchConnections: (accessToken: string, options?: RequestOptions) =>
                executeOperation(
                    suspendInput(() => owner.fetchConnections(accessToken, oauthOwnerOptions(options))),
                    "oauth.fetchConnections",
                    options,
                ),
            introspect: (token: string, options?: RequestOptions) =>
                executeOperation(
                    suspendInput(() => owner.introspect(token, oauthOwnerOptions(options))),
                    "oauth.introspect",
                    options,
                ),
            request: <T = unknown>(accessToken: string, input: OAuthRequestInput, options?: RequestOptions) =>
                executeOperation(
                    suspendInput(() => owner.request<T>(accessToken, input, oauthOwnerOptions(options))),
                    "oauth.request",
                    options,
                ),
            call: <R extends OAuthRestRoute>(
                accessToken: string,
                route: R,
                ...args: OAuthCallArguments<R, RequestOptions>
            ) => {
                const [input, options] = args as [OAuthCallInput<R> | undefined, RequestOptions | undefined]
                return executeOperation(
                    suspendInput(() => owner.call<R>(accessToken, route, input, oauthOwnerOptions(options))),
                    "oauth.request",
                    options,
                )
            },
            shutdown,
            [Symbol.asyncDispose]: async () => {
                await shutdown()
            },
        })
    },
    createPkce,
    createState,
})
