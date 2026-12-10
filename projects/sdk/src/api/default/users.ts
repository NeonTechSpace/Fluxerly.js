import type {
    SelfUser,
    User,
    UserOperationFailure,
    UserProfile,
    UserProfileQuery,
    UserTagCheckInput,
    UserTagCheckResult,
} from "#sdk/users"
import type { ResultAsync } from "neverthrow"
import type { CancelledError, ConfigurationError } from "#sdk/errors"
import type { RequestOptions } from "./options.js"

/**
 * Read public user account and profile data, without connecting the gateway.
 * Use get for an explicitly enabled local account cache, or fetch for a remote read.
 * HTTP calls start immediately with the client's default deadline (rest.defaultTimeoutMs, 30,000 ms unless configured) and bounded eligible read retries.
 * Any writes retry only confirmed rate-limit rejection, not an uncertain outcome.
 * Abort waits for cleanup and returns CancelledError.
 * Unexpected failures reject with SdkDefect
 *
 * @category Users and DMs
 */
export interface Users {
    /**
     * Look up a public account in the optional cache using its decimal ID, without a request.
     * A hit may be stale and becomes more recently used without extending its age.
     * A miss produces undefined.
     * An invalid ID is misuse: The default API throws UserOperationError with reason input and the native API dies with it.
     * A closing or closed client has no cache, so the result is undefined
     *
     * @remarks
     * Returns the value synchronously.
     * Unexpected failures throw SdkDefect
     */
    get(id: string): User | undefined
    /**
     * Look up the bot's own public account as the gateway's READY reported it, without a request.
     * The result is undefined until this client's first READY, and also while no READY has carried a complete public account.
     * A later READY with a complete public account, such as for a new session, replaces it, while an incomplete one keeps the previous account.
     * Other user updates and fetchSelf results do not change it, so its username or avatar can be stale.
     * The value remains available after the client stops.
     * This lookup never fails. Use fetchSelf for a current remote snapshot
     *
     * @remarks
     * Returns the value synchronously
     */
    getSelf(): User | undefined
    /**
     * Fetch a public account snapshot by decimal user ID.
     * An unknown user fails with reason notFound rather than an empty result.
     * With the user cache enabled, a concurrent fetch of another user ID does not keep this result from being stored, unless more than 256 user IDs are being read at once
     */
    fetch(
        id: string,
        options?: RequestOptions,
    ): ResultAsync<User, UserOperationFailure | CancelledError | ConfigurationError>
    /**
     * Return a public account from the enabled user cache when present, or fetch it remotely while coalescing
     * concurrent misses for the same user ID onto one in-flight request.
     * Each caller keeps its own deadline and cancellation boundary. Cancelling one caller detaches only that caller,
     * while cancelling the last waiter cancels the underlying fetch.
     * Invalid input or options fail before joining any in-flight request
     */
    getOrFetch(
        id: string,
        options?: RequestOptions,
    ): ResultAsync<User, UserOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch a user's privacy-filtered profile, optionally with community context, mutual friends or mutual communities.
     * The frozen result includes documented identity, profile, community member, badge, connection, mutual and premium
     * fields returned by Fluxer.
     * The isLimited field reports Fluxer's privacy restriction, not missing community membership.
     * A guildProfile of null means no contextual profile was supplied, not proof the user is outside the community.
     * No gateway connection, hidden member fetch or account or profile cache use is performed, and each call issues a separate read.
     * Users' shared deadlines and eligible read retries apply.
     * Fluxer may clear expired premium state while serving this GET.
     * Invalid input, denied access or a malformed response fails with UserOperationError for users.fetchProfile.
     * Cancellation affects this request only and waits for cleanup
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * export function profileExample(client: Client, userId: string, guildId: string) {
     *     return client.users.fetchProfile(userId, { guildId })
     * }
     * ```
     */
    fetchProfile(
        id: string,
        query?: UserProfileQuery,
        options?: RequestOptions,
    ): ResultAsync<UserProfile, UserOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch the authenticated account snapshot from GET /users/@me, including SelfUser private fields when Fluxer
     * supplies them.
     * With the user cache enabled, only public User fields are stored so cached reads and snapshots never retain
     * private fields. Because the bot's ID is unknown until the response arrives, some concurrent user cache changes
     * keep the result out of the cache, such as another users.fetch or users.fetchSelf call, a user update event or a
     * lost gateway connection
     */
    fetchSelf(
        options?: RequestOptions,
    ): ResultAsync<SelfUser, UserOperationFailure | CancelledError | ConfigurationError>
    /**
     * Return the bot's own public account from READY or the enabled user cache when present, or fetch it remotely from
     * GET /users/@me while coalescing concurrent misses onto one in-flight request.
     * Each caller keeps its own deadline and cancellation boundary. Cancelling one caller detaches only that caller,
     * while cancelling the last waiter cancels the underlying fetch.
     * Invalid options fail before joining any in-flight request
     */
    getOrFetchSelf(
        options?: RequestOptions,
    ): ResultAsync<User, UserOperationFailure | CancelledError | ConfigurationError>
    /**
     * Check whether a username and discriminator tag combination is already taken via GET /users/check-tag.
     * Validates username (1 through 32 ASCII letters, digits or underscores) and discriminator (1 through 4 ASCII digits)
     * locally before sending. Results are frozen and never cached
     */
    checkTag(
        input: UserTagCheckInput,
        options?: RequestOptions,
    ): ResultAsync<UserTagCheckResult, UserOperationFailure | CancelledError | ConfigurationError>
}
