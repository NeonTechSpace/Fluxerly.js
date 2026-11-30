import type { BotApplication, BotApplicationOperationFailure, PublicApplication } from "#sdk/application"
import type * as Effect from "effect/Effect"
import type { RequestOptions } from "#sdk/client"

/** Read the application associated with this bot token and public OAuth2 application metadata.
 * No gateway connection is required.
 * Effects start when executed and can be run again, using the caller's services, the client's default deadline (rest.defaultTimeoutMs, 30,000 ms unless configured) and at most two transient read retries.
 * Returns frozen documented application fields without caching, and never exposes client secrets, verification keys, bot tokens or private session fields.
 * Fluxer remains authoritative for application visibility and installability. These reads neither manage an application nor open an authorization page.
 * Input, HTTP and malformed-response failures use BotApplicationOperationError. Closure uses ClientClosedError. Interruption and defects remain in the Cause
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import { links, type Client } from "@neontechspace/fluxerly/effect"
 * export const applicationExample = (client: Client) => Effect.gen(function* () {
 *     const application = yield* client.application.fetch()
 *     return links.installation(application.id, { permissions: 0n })
 * })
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
    fetch(options?: RequestOptions): Effect.Effect<BotApplication, BotApplicationOperationFailure>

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
    ): Effect.Effect<PublicApplication, BotApplicationOperationFailure>
}
