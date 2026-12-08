import type * as Effect from "effect/Effect"
import type {
    ExperimentFetchOptions,
    ExperimentFetchResult,
    InstanceBadgePage,
    InstanceBadgeQuery,
    InstanceResolveError,
    ResolvedInstance,
} from "#sdk/instance"
import type { RequestOptions } from "#sdk/client"
import type { GuildOperationFailure } from "#sdk/guilds"

export type { ResolvedInstance }

/**
 * Return the shared resolved-instance value for native callers.
 * Its asset and link helpers already return plain values in both APIs, so no Effect wrapping is needed
 */
export function effectInstance(value: ResolvedInstance): ResolvedInstance {
    return value
}

/**
 * Resolve the service addresses and URL helpers for the instance selected at client creation
 *
 * The resolve method starts when executed and uses the caller's Effect services. Concurrent callers share one document read
 * that runs in the client Scope. Interrupting one caller releases only that caller's wait. A successful immutable
 * result is reused without refresh until client shutdown
 *
 * The resolved assets and links helpers return URLs directly, the same as in the default API.
 * They throw AssetUrlError or HelperError for invalid input, and such a throw inside Effect code becomes a defect
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import type { Client } from "@neontechspace/fluxerly/effect"
 * export const instanceExample = (client: Client) => Effect.gen(function* () {
 *     const resolved = yield* client.instance.resolve({ timeoutMs: 10_000 })
 *     const channel = resolved.links.channel({ id: "1750000000000000000" })
 *     const avatar = resolved.assets.defaultAvatar("1750000000000000000")
 *     return { api: resolved.endpoints.apiPublic, channel, avatar }
 * })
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
     * Cleanup defects remain in the Cause alongside any failure or interruption. Effect reports a failure that occurs
     * together with a cleanup defect as a defect that keeps the failure's value
     */
    resolve(options?: RequestOptions): Effect.Effect<ResolvedInstance, InstanceResolveError>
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
    ): Effect.Effect<InstanceBadgePage, GuildOperationFailure>
    /**
     * Read this caller's active feature experiment assignments from /experiments, optionally sending If-None-Match
     * with a previously returned etag so Fluxer may answer HTTP 304 Not Modified without a body.
     * It uses the client's REST slots and queue limits, and read failures retry like other reads.
     * Nothing is cached. Expected failures are GuildOperationError with operation instance.fetchExperiments, or ClientClosedError
     */
    fetchExperiments(options?: ExperimentFetchOptions): Effect.Effect<ExperimentFetchResult, GuildOperationFailure>
}
