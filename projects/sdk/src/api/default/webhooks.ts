import type { Webhook, CreatedWebhook, WebhookCreate, WebhookEdit, WebhookOperationFailure } from "#sdk/webhooks"
import type { ResultAsync } from "neverthrow"
import type { CancelledError, ConfigurationError } from "#sdk/errors"
import type { AuditedRequestOptions, RequestOptions } from "./options.js"

/**
 * Manage webhooks with this bot's credentials, without connecting the gateway.
 * Use createWebhookClient for a separate client that sends using a webhook's own token.
 * Metadata excludes tokens.
 * There is no webhook cache or hidden credential storage.
 * The default total deadline, rest.defaultTimeoutMs (30,000 ms unless configured), includes capacity, rate-limit and retry waits.
 * Eligible reads have bounded retries.
 * Writes retry only confirmed rate-limit rejection.
 * Success JSON is limited to 16 MiB before parsing, not total memory.
 * Malformed or larger successes return reason response.
 * After dispatch, a failed response can leave the write applied and is not retried automatically.
 * Abort returns CancelledError after cleanup.
 * Unexpected failures reject with SdkDefect.
 * Client shutdown rejects new work and waits for active request cleanup.
 * Separate clients do not coordinate rate limits unless a shared rest.rateLimitCoordinator is configured
 *
 * @category Invites and webhooks
 */
export interface Webhooks {
    /**
     * Create an incoming webhook in a text, voice, announcement, forum or media channel using the bot's permissions.
     * Fluxer requires ViewChannel and ManageWebhooks on the channel.
     * The result separates metadata from redacted credentials, which expose the token only through revealToken.
     * Credentials passed to createWebhookClient must remain private.
     * An unknown outcome may have left the webhook created
     */
    create(
        channelId: string,
        input: WebhookCreate,
        options?: AuditedRequestOptions,
    ): ResultAsync<CreatedWebhook, WebhookOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch incoming, follower or unknown-kind metadata by decimal ID, discarding any returned token.
     * Fluxer requires ViewChannel and ManageWebhooks on the webhook's channel.
     * Follower sources are present only while they exist and the original creator can view them.
     * Missing source metadata does not prove deletion. A missing webhook fails with reason notFound
     */
    fetch(
        id: string,
        options?: RequestOptions,
    ): ResultAsync<Webhook, WebhookOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch an incoming webhook by decimal ID together with its redacted token credentials.
     * Fluxer requires ViewChannel and ManageWebhooks on the webhook's channel.
     * Returns both metadata and separate WebhookCredentials suitable for createWebhookClient.
     * Fails with WebhookOperationError reason response when the target is a channel follower or when Fluxer omits the
     * token. Keep credentials private and out of logs
     */
    fetchCredentials(
        id: string,
        options?: RequestOptions,
    ): ResultAsync<CreatedWebhook, WebhookOperationFailure | CancelledError | ConfigurationError>
    /**
     * List the channel's accessible incoming, follower and unknown-kind webhook metadata without pagination.
     * Fluxer requires ViewChannel and ManageWebhooks on the channel.
     * No tokens are retained and no webhook cache is filled
     */
    fetchForChannel(
        channelId: string,
        options?: RequestOptions,
    ): ResultAsync<readonly Webhook[], WebhookOperationFailure | CancelledError | ConfigurationError>
    /**
     * List the community's accessible incoming, follower and unknown-kind webhook metadata.
     * Fluxer requires ManageWebhooks at the community level and returns only webhooks in channels where the bot has
     * ViewChannel and ManageWebhooks.
     * Concurrent changes mean this is not a stable snapshot
     */
    fetchForGuild(
        guildId: string,
        options?: RequestOptions,
    ): ResultAsync<readonly Webhook[], WebhookOperationFailure | CancelledError | ConfigurationError>
    /**
     * Change the supplied incoming or follower webhook settings, including its destination channel.
     * Fluxer requires ViewChannel and ManageWebhooks on the webhook's channel, and also on the destination channel when
     * moving it.
     * Followers can be renamed or moved to a text channel in the same community, but an avatar change fails
     * with field avatar and Fluxer code INVALID_FORMAT. Incoming webhooks allow text, voice, announcement, forum or media destinations in the same community.
     * Moving emits Webhooks Update for the old and new channel. The SDK does not synthesize those events.
     * Returned metadata excludes credentials. A failed response does not guarantee the changes were rolled back
     */
    edit(
        id: string,
        input: WebhookEdit,
        options?: AuditedRequestOptions,
    ): ResultAsync<Webhook, WebhookOperationFailure | CancelledError | ConfigurationError>
    /**
     * Delete an incoming webhook and revoke its credential, or delete a follower webhook to unfollow its source.
     * Fluxer requires ViewChannel and ManageWebhooks on the webhook's channel.
     * Existing webhook messages remain. Fluxer emits Webhooks Update for the destination channel.
     * The SDK does not synthesize that event. A failure does not restore a deleted follow or revoked credential
     */
    delete(
        id: string,
        options?: AuditedRequestOptions,
    ): ResultAsync<void, WebhookOperationFailure | CancelledError | ConfigurationError>
}
