import type { Guild, GuildListQuery, GuildListSummary, GuildRole } from "#sdk/guilds"
import * as Effect from "effect/Effect"
import type * as Redacted from "effect/Redacted"
import * as Scope from "effect/Scope"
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
    type OAuthConfig as BaseOAuthConfig,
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
import type { RequestOptions } from "#sdk/client"

/**
 * Configuration for creating an Effect-native OAuth client, accepting either a plain string or an Effect Redacted
 * clientSecret so server secrets can stay wrapped in Redacted values
 *
 * @category OAuth
 */
export interface OAuthConfig extends Omit<BaseOAuthConfig, "clientSecret"> {
    /** Application client secret retained until shutdown, accepted as a string or Effect Redacted<string> */
    readonly clientSecret: string | Redacted.Redacted<string>
}

/**
 * Use OAuth to access a user's Fluxer account with their consent and a server-held client secret.
 * The scope that creates this client shuts it down
 *
 * The application handles consent, browser callbacks, state checks, token storage and refresh coordination
 *
 * The fetchUser, fetchGuilds, fetchGuild, fetchGuildRoles and fetchConnections methods read delegated user,
 * community, role and connection data. Use call for typed OAuth-capable routes or request to call additional
 * delegated Fluxer API routes with the user's access token, because client.rest.request always sends the bot token
 *
 * The client keeps a copy of the secret until shutdown and runs at most eight operations at once.
 * While eight are running, another operation fails at once with OAuthOperationError reason busy instead of waiting.
 * Response bodies are capped at 1 MiB. Requests never retry automatically.
 * The timeoutMs option defaults to 30,000 for discovery and the operation, with request cleanup awaited afterward.
 * Malformed options fail with a local input error before discovery.
 * Discovery throttling fails with OAuthOperationError reason rateLimit, outcome notDispatched, status 429 and the server's retryAfterMs when available
 *
 * Expected failures use Effect's error channel. Interruption and cleanup defects remain in Cause.
 * Response and discovery cleanup faults keep their original values as Cause defects, and describeError masks credential patterns in them
 *
 * Operation input properties are read during execution, with throwing accessors retained as defects
 *
 * @category OAuth
 */
export interface OAuthClient {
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
    ): Effect.Effect<string, OAuthOperationFailure>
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
    ): Effect.Effect<OAuthTokens, OAuthOperationFailure>
    /**
     * Exchange a refresh token for a new access and refresh token pair.
     * Form tokens must contain 1–256 well-formed UTF-16 units without surrounding whitespace, U+000C or U+202E.
     * Invalid values fail locally rather than being normalized, and this also applies to revoke and introspect tokens.
     * Fluxer rotates refresh tokens.
     * The application must coordinate refreshes and atomically replace both stored tokens after success, so it never stores a mixed pair.
     * A refresh with an unknown outcome must not be retried, because it may have rotated the token.
     * Network failures retain only sanitized transport facts in cause
     */
    refresh(refreshToken: string, options?: RequestOptions): Effect.Effect<OAuthTokens, OAuthOperationFailure>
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
    ): Effect.Effect<void, OAuthOperationFailure>
    /**
     * Fetch the delegated user's identity with an access token granted the identify scope.
     * Additional identity fields depend on the token's scopes.
     * The access token is not retained by this client.
     * Failures identify a read in details.read, so errors.isRetryable can classify transient failures without implying a token change.
     * Requests are not retried automatically, and network causes retain only sanitized transport facts
     */
    fetchIdentity(accessToken: string, options?: RequestOptions): Effect.Effect<OAuthIdentity, OAuthOperationFailure>
    /**
     * Fetch the delegated user's account from `GET /users/@me` with an access token granted the identify scope.
     * The result holds the public user, the profile and the premium type. With the email scope it also holds the email
     * address and whether it is confirmed, and without it email is null and verified is absent.
     * Fluxer never shares other private account fields with an access token, whatever its scopes.
     * The access token is not retained by this client.
     * Failures identify a read in details.read for errors.isRetryable. Requests are not retried automatically,
     * and network causes retain only sanitized transport facts
     */
    fetchUser(accessToken: string, options?: RequestOptions): Effect.Effect<OAuthUser, OAuthOperationFailure>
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
    ): Effect.Effect<OAuthAuthorization, OAuthOperationFailure>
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
    ): Effect.Effect<readonly GuildListSummary[], OAuthOperationFailure>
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
    ): Effect.Effect<Guild, OAuthOperationFailure>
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
    ): Effect.Effect<readonly GuildRole[], OAuthOperationFailure>
    /**
     * Fetch the delegated user's full connections list with a connections-scoped access token.
     * The client neither creates, verifies, reorders nor retains those connections.
     * Failures identify a read in details.read for errors.isRetryable. Requests are not retried automatically,
     * and network causes retain only sanitized transport facts
     */
    fetchConnections(
        accessToken: string,
        options?: RequestOptions,
    ): Effect.Effect<readonly OAuthConnection[], OAuthOperationFailure>
    /**
     * Inspect an access or refresh token using this client's ID and secret through HTTP Basic authentication.
     * An inactive result does not explain expiry or revocation, prove token ownership or establish whether it ever existed.
     * Failures identify a read in details.read for errors.isRetryable. Requests are not retried automatically,
     * and network causes retain only sanitized transport facts
     */
    introspect(token: string, options?: RequestOptions): Effect.Effect<OAuthIntrospection, OAuthOperationFailure>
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
    ): Effect.Effect<OAuthRequestResponse<T>, OAuthOperationFailure>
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
    ): Effect.Effect<OAuthRequestResponse<OAuthRestRouteResponse<R>>, OAuthOperationFailure>
    /**
     * Permanently stop OAuth work, reject new work, release the client's copied secret and abort active requests.
     * Shutdown waits for fetch and response-reader cleanup.
     * A response-cleanup failure in an active operation fails that operation, while shutdown waits for it and may itself succeed.
     * A failure in shutdown's own discovery cleanup fails shutdown
     *
     * @remarks
     * Those cleanup defects remain in the affected Effect's Cause
     */
    shutdown(): Effect.Effect<void>
}

/**
 * Create a server-side OAuth client, or generate S256 PKCE and state values for an authorization request.
 * The create method returns an Effect that requires Scope. Invalid configuration is misuse and dies with ConfigurationError.
 * The application owns consent, callback correlation, state validation, token storage, installation policy and coordinated refresh
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import { oauth, OAuthScopes } from "@neontechspace/fluxerly/effect"
 *
 * export const oauthEffectExample = Effect.scoped(
 *     Effect.gen(function* () {
 *         const client = yield* oauth.create({ clientId: "123", clientSecret: "server-held-secret" })
 *         const pkce = oauth.createPkce()
 *         const url = yield* client.authorizationUrl({
 *             redirectUri: "https://app.example.test/oauth/callback",
 *             scopes: [OAuthScopes.Identify, OAuthScopes.Bot],
 *             state: "caller-correlated-state",
 *             codeChallenge: pkce.challenge,
 *             guildId: "456",
 *             permissions: 0n,
 *         })
 *         // Store the verifier with the matching state in a one-use server record before redirecting the browser.
 *         // Use it to exchange the callback code, and keep it out of browser responses and logs
 *         return { url, codeVerifier: pkce.verifier }
 *     }),
 * )
 * ```
 *
 * @category OAuth
 */
export const oauth: Readonly<{
    /** Create the OAuth client when this Effect executes, without making a request.
     * Invalid client credentials or instance settings are misuse and die with ConfigurationError. Unexpected failures remain defects in the Cause.
     * Scope closure calls shutdown
     */
    create: (config: OAuthConfig) => Effect.Effect<OAuthClient, never, Scope.Scope>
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
    create: (config: OAuthConfig): Effect.Effect<OAuthClient, never, Scope.Scope> =>
        Effect.gen(function* () {
            const owner = yield* makeOAuthOwner(config, Scope.makeUnsafe(), true).pipe(Effect.orDie)
            yield* Effect.addFinalizer(() => owner.shutdown())
            return Object.freeze({
                authorizationUrl: (input: OAuthAuthorizationInput, options?: RequestOptions) =>
                    owner.authorizationUrl(input, options),
                exchangeCode: (input: OAuthCodeExchangeInput, options?: RequestOptions) =>
                    owner.exchangeCode(input, options),
                refresh: (refreshToken: string, options?: RequestOptions) => owner.refresh(refreshToken, options),
                revoke: (
                    input: { readonly token: string; readonly tokenTypeHint?: "access_token" | "refresh_token" },
                    options?: RequestOptions,
                ) => owner.revoke(input, options),
                fetchIdentity: (accessToken: string, options?: RequestOptions) =>
                    owner.fetchIdentity(accessToken, options),
                fetchUser: (accessToken: string, options?: RequestOptions) => owner.fetchUser(accessToken, options),
                fetchAuthorization: (accessToken: string, options?: RequestOptions) =>
                    owner.fetchAuthorization(accessToken, options),
                fetchGuilds: (accessToken: string, query?: GuildListQuery, options?: RequestOptions) =>
                    owner.fetchGuilds(accessToken, query, options),
                fetchGuild: (accessToken: string, guildId: string, options?: RequestOptions) =>
                    owner.fetchGuild(accessToken, guildId, options),
                fetchGuildRoles: (accessToken: string, guildId: string, options?: RequestOptions) =>
                    owner.fetchGuildRoles(accessToken, guildId, options),
                fetchConnections: (accessToken: string, options?: RequestOptions) =>
                    owner.fetchConnections(accessToken, options),
                introspect: (token: string, options?: RequestOptions) => owner.introspect(token, options),
                request: <T = unknown>(accessToken: string, input: OAuthRequestInput, options?: RequestOptions) =>
                    owner.request<T>(accessToken, input, options),
                call: <R extends OAuthRestRoute>(
                    accessToken: string,
                    route: R,
                    ...args: OAuthCallArguments<R, RequestOptions>
                ) => {
                    const [input, options] = args as [OAuthCallInput<R> | undefined, RequestOptions | undefined]
                    return owner.call<R>(accessToken, route, input, options)
                },
                shutdown: () => owner.shutdown(),
            })
        }),
    createPkce,
    createState,
})
