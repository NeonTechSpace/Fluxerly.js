import type { ResultAsync } from "neverthrow"
import type {
    ExperimentFetchResult,
    InstanceBadgePage,
    InstanceBadgeQuery,
    InstanceResolveError,
    ResolvedInstance,
} from "#sdk/instance"
import type { CancelledError, ConfigurationError } from "#sdk/errors"
import type { GuildOperationFailure } from "#sdk/guilds"
import type { ExperimentFetchOptions, RequestOptions } from "./options.js"

/**
 * Find the selected Fluxer instance's endpoints and build links and asset URLs for it.
 * The resolve method fetches the unauthenticated well-known document only when needed.
 * Concurrent callers share that request.
 * A successful frozen result is retained until client shutdown, without background refresh.
 * Cancelling one caller leaves other callers using the request.
 * The last departing caller waits for discovery cleanup
 *
 * @example
 * ```ts
 * import type { Client } from "@neontechspace/fluxerly"
 * export async function instanceExample(client: Client) {
 *     const resolved = await client.instance.resolve({ timeoutMs: 10_000 })
 *     if (resolved.isErr()) return resolved
 *     const channel = resolved.value.links.channel({ id: "1750000000000000000" })
 *     return { api: resolved.value.endpoints.apiPublic, channel }
 * }
 * ```
 *
 * @category Client and lifecycle
 */
export interface Instance {
    /**
     * Resolve this client's instance endpoints and its pure link and asset URL helpers.
     * The unauthenticated discovery request is shared with other resolves, REST work or gateway startup.
     * The timeoutMs option defaults to 30,000 for this wait only.
     * Cancellation releases only this wait, while other users can keep the shared discovery read alive.
     * Document, rate-limit, timeout, closure and invalid timeout-option failures are expected failures
     *
     * @remarks
     * Unexpected cleanup failures reject with SdkDefect, retaining safe details of any accompanying failure or interruption
     */
    resolve(
        options?: RequestOptions,
    ): ResultAsync<ResolvedInstance, InstanceResolveError | CancelledError | ConfigurationError>
    /**
     * Read the custom badges that communities on this instance can show, by ID or one page at a time, such as the
     * names and images for a Guild's badgeIds.
     * It uses the client's REST slots and queue limits, and read failures retry like other reads.
     * Nothing is cached, so keep the page and reuse it while its version is unchanged.
     * Expected failures are GuildOperationError with operation instance.fetchBadges, or ClientClosedError
     */
    fetchBadges(
        query?: InstanceBadgeQuery,
        options?: RequestOptions,
    ): ResultAsync<InstanceBadgePage, GuildOperationFailure | CancelledError | ConfigurationError>
    /**
     * Read this caller's active feature experiment assignments from /experiments, optionally sending If-None-Match
     * with a previously returned etag so Fluxer may answer HTTP 304 Not Modified without a body.
     * It uses the client's REST slots and queue limits, and read failures retry like other reads.
     * Nothing is cached. Expected failures are GuildOperationError with operation instance.fetchExperiments, or ClientClosedError
     */
    fetchExperiments(
        options?: ExperimentFetchOptions,
    ): ResultAsync<ExperimentFetchResult, GuildOperationFailure | CancelledError | ConfigurationError>
}
