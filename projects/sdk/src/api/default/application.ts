import type { BotApplication, BotApplicationOperationFailure, PublicApplication } from "#sdk/application"
import type { ResultAsync } from "neverthrow"
import type { CancelledError, ConfigurationError } from "#sdk/errors"
import type { RequestOptions } from "./options.js"

/**
 * Read the authenticated bot's application identity and public OAuth2 application metadata.
 * No gateway connection, application management or authorization-page navigation is performed.
 * Each GET uses shared request limits, the client's default deadline (rest.defaultTimeoutMs, 30,000 ms unless configured) and at most two transient read retries.
 * Frozen results are not cached, and client secrets, bot tokens and private session fields are excluded.
 * Fluxer decides application visibility and installability.
 * Input, HTTP and malformed-response failures return BotApplicationOperationError.
 * Closure returns ClientClosedError.
 * Abort waits for cleanup and returns CancelledError.
 * Unexpected failures reject with SdkDefect
 *
 * @example
 * ```ts
 * import { links, type Client } from "@neontechspace/fluxerly"
 * export async function applicationExample(client: Client) {
 *     const application = await client.application.fetch()
 *     return application.isErr() ? application : links.installation(application.value.id, { permissions: 0n })
 * }
 * ```
 *
 * @category Client and lifecycle
 */
export interface CurrentBotApplication {
    /**
     * Fetch this bot token's application data from /oauth2/applications/@me.
     * Only the documented fields are returned, frozen, without cache storage, gateway events, owner profile lookup or follow-up requests.
     * The timeoutMs option bounds this read only and does not change the gateway startup deadline.
     * Cancelling it affects only this read and never changes the application
     */
    fetch(
        options?: RequestOptions,
    ): ResultAsync<BotApplication, BotApplicationOperationFailure | CancelledError | ConfigurationError>

    /**
     * Fetch public metadata for one OAuth2 application from /oauth2/applications/{applicationId}/public.
     * Validates applicationId locally as a decimal snowflake string before sending.
     * Returns frozen public application fields, including public bot user metadata when present, without caching and
     * without exposing bot tokens or current_user.
     * The timeoutMs option bounds this read only and does not change the gateway startup deadline.
     * Cancelling it affects only this read and never changes the application
     */
    fetchPublic(
        applicationId: string,
        options?: RequestOptions,
    ): ResultAsync<PublicApplication, BotApplicationOperationFailure | CancelledError | ConfigurationError>
}
