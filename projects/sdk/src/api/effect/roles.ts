import type {
    CanManageOptions,
    GuildRole,
    RoleReference,
    RolePosition,
    RoleHoistPosition,
    RoleCreate,
    RoleEdit,
    GuildOperationFailure,
} from "#sdk/guilds"
import type * as Effect from "effect/Effect"
import type { RequestOptions, AuditedRequestOptions } from "#sdk/client"

/** Read or change community roles, their permission bits and their ordering.
 * Methods return Effects and share Guilds' HTTP concurrency limits, deadlines and read retries.
 * Writes retry only confirmed 429 rejections.
 * Fluxer enforces permissions and hierarchy, and the SDK does not predict permissions locally.
 * Interruption waits for owned cleanup but cannot undo write requests already sent. Success is not a gateway acknowledgement.
 * Expected failures use GuildOperationError or ClientClosedError. Defects and interruption retain Cause.
 * Inputs are copied on execution, not Effect construction. Returned roles contain bigint permissions and require explicit JSON conversion.
 * Every remote role mutation accepts AuditedRequestOptions. Read methods reject auditReason
 *
 * @category Roles and permissions
 */
export interface Roles {
    /**
     * Look up a role by decimal guildId and id in the enabled cache, including the everyone role.
     * No request is made.
     * The cache misses, stale-snapshot warnings, misuse and recency rules of guilds.get apply
     */
    get(role: RoleReference): Effect.Effect<GuildRole | undefined>
    /**
     * Look up every role of a community by decimal guildId in the enabled cache, including the everyone role.
     * No request is made. The frozen list is ordered as roles.fetchAll orders it, highest in the hierarchy first: Larger
     * positions first, and the smaller numeric ID first between equal positions.
     * The result is undefined unless the cache holds the complete list. A guildCreate event makes the list complete, as does
     * a full role read, such as roles.fetchAll, that finishes while the community's shard is connected, when no role event,
     * role write or lost connection overlapped it. Only role events keep the list current, so a read while that shard is not
     * connected, such as before connect, leaves it unknown. Later role create and update events keep it complete.
     * Removing any of the community's roles makes it unknown again, whether by a role deletion event, expiry, capacity
     * eviction, cache.delete or cache.clear, as does a role the cache does not keep because of its limits or maxAgeMs.
     * So does every role write by the bot that succeeds or has an unknown outcome, including create, edit and reorder.
     * A shard's new session, including its first, makes it unknown until the next guildCreate, while a resumed session keeps it.
     * The roles limit, 1,000 entries unless configured, counts roles of every community together, so a bot in many
     * communities needs a larger limit to keep complete lists.
     * An invalid ID is misuse: The default API throws GuildOperationError with reason input and the native API dies with it.
     * A closing or closed client has no cache, so the result is undefined
     *
     * @example
     * ```ts
     * import { Effect } from "effect"
     * import type { Client } from "@neontechspace/fluxerly/effect"
     * export const roleNamesExample = (client: Client, guildId: string) =>
     *     client.roles.getAll(guildId).pipe(
     *         Effect.flatMap((cached) => (cached ? Effect.succeed(cached) : client.roles.fetchAll(guildId))),
     *         Effect.map((roles) => roles.map((role) => role.name)),
     *     )
     * ```
     */
    getAll(guildId: string): Effect.Effect<readonly GuildRole[] | undefined>
    /**
     * Fetch the community's current role list, including everyone, in server order.
     * This always reads remotely, without pagination or background refresh
     */
    fetchAll(guildId: string, options?: RequestOptions): Effect.Effect<readonly GuildRole[], GuildOperationFailure>
    /**
     * Fetch a frozen record of member counts keyed by decimal role ID for the given decimal guildId.
     * Each role has a count, including zero for unused roles, except the implicit everyone role, which is absent.
     * Fluxer requires ManageRoles and can return counts up to 30 seconds old. This read bypasses the SDK caches
     * and needs no gateway connection. The timeoutMs budget includes retries and defaults to rest.defaultTimeoutMs.
     *
     * @remarks
     * Each Effect execution starts a request. Interruption waits for cleanup.
     * A denied request or malformed response fails with GuildOperationError
     */
    fetchMemberCounts(
        guildId: string,
        options?: RequestOptions,
    ): Effect.Effect<Readonly<Record<string, number>>, GuildOperationFailure>
    /**
     * Return the community's complete cached role list from roles.getAll when known complete, or fetch it remotely
     * while coalescing concurrent misses for the same guildId onto one in-flight request.
     * Each caller keeps its own deadline and cancellation boundary. Cancelling one caller detaches only that caller,
     * while cancelling the last waiter cancels the underlying fetch.
     * Invalid input or options fail before joining any in-flight request
     */
    getAllOrFetch(guildId: string, options?: RequestOptions): Effect.Effect<readonly GuildRole[], GuildOperationFailure>
    /**
     * Check whether the bot, or the member named by options.actorUserId, can manage a target role in the community's role hierarchy.
     * Pass actorUserId to check a moderator who ran a command, such as `{ actorUserId: message.author.id }`.
     * By default the helper fetches fresh guild, actor member and role data in parallel, then applies hierarchy.canManageRole.
     * Pass `{ preferCache: true }` to reuse enabled guild, member and role caches when every required snapshot is present.
     * Fails with reason notFound when the community's role list does not contain the requested role ID.
     * One default deadline, rest.defaultTimeoutMs (30,000 ms unless configured), covers any remote reads.
     * Failure or cancellation waits for sibling request cleanup.
     * No helper result is retained, while underlying reads can still populate enabled resource caches.
     * A true result covers only hierarchy using separate observations that may change before an action.
     * It does not check permission bits or MFA, authorize an action or perform it
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly/effect"
     * export const canManageRoleExample = (client: Client, guildId: string, id: string) =>
     *     client.roles.fetchCanManage({ guildId, id })
     * ```
     */
    fetchCanManage(role: RoleReference, options?: CanManageOptions): Effect.Effect<boolean, GuildOperationFailure>
    /**
     * Create a role with a name, optional color and permission flags.
     * The permissions input defaults to 0n, rather than copying the everyone role's grants.
     * Supplied permissions must be from 0n through 9_223_372_036_854_775_807n.
     * Explicit permissions use Fluxer's feature opt-in for ViewChannelMembers.
     * The result reports the actual server grants, which can differ from the request.
     * Use a separate edit to change hoist or mentionable settings.
     * The application manages the created role afterward.
     * After an unknown outcome, use fetchAll before deciding whether to create again
     *
     * @example
     * ```ts
     * import { Permissions, type Client } from "@neontechspace/fluxerly/effect"
     * export const createRoleExample = (client: Client, guildId: string) =>
     *     client.roles.create(guildId, {
     *         name: "Readers",
     *         permissions: Permissions.ViewChannel | Permissions.ReadMessageHistory,
     *     })
     * ```
     */
    create(
        guildId: string,
        input: RoleCreate,
        options?: AuditedRequestOptions,
    ): Effect.Effect<GuildRole, GuildOperationFailure>
    /**
     * Change only supplied role fields and return the server's snapshot.
     * Empty inputs and unknown fields fail locally.
     * The permissions input replaces all raw grants rather than adding flags, and can set or clear ViewChannelMembers.
     * The replacement must be from 0n through 9_223_372_036_854_775_807n, and larger received masks cannot be written unchanged.
     * The everyone role accepts only color and permissions.
     * Other supplied fields fail, even in a mixed input
     */
    edit(
        role: RoleReference,
        input: RoleEdit,
        options?: AuditedRequestOptions,
    ): Effect.Effect<GuildRole, GuildOperationFailure>
    /**
     * Delete a role and remove its member assignments in Fluxer.
     * The everyone role cannot be deleted. Fluxer blocks deletion of a managed role while its bot is a member.
     * Fluxer removes the role from each member in separate writes before it deletes the role, and does not roll them back.
     * A failure can leave the role in place after some members already lost it, so fetch the role and the affected members again before retrying.
     * HTTP 204 succeeds with no value, without proving member-event delivery.
     * Deletion invalidates role, member and affected guild snapshots. Fluxer keeps the last required role ID in a section to prevent opening access.
     * Snapshots already returned to the caller remain unchanged
     */
    delete(role: RoleReference, options?: AuditedRequestOptions): Effect.Effect<void, GuildOperationFailure>
    /**
     * Change role hierarchy positions using distinct role IDs and nonnegative safe-integer positions.
     * Fluxer takes at most 10,000 entries in one call, and a longer list fails before sending.
     * The everyone role cannot move.
     * HTTP 204 succeeds with no value and no new role list.
     * Fluxer normalizes manageable positions, so use fetchAll if final order matters.
     * This is not a transaction.
     * A failure can leave partial changes, requiring a fresh read before recovery
     */
    reorder(
        guildId: string,
        positions: readonly RolePosition[],
        options?: AuditedRequestOptions,
    ): Effect.Effect<void, GuildOperationFailure>
    /**
     * Set roles' display positions without changing their permission hierarchy or enabling hoist.
     * Pass a nonempty list of at most 10,000 distinct role IDs with integer hoistPosition values from -2,147,483,648 through 2,147,483,647.
     * The everyone role is excluded.
     * Fluxer checks ManageRoles and hierarchy.
     * HTTP 204 succeeds with no value, not a role list.
     * Successful writes and writes with unknown outcomes invalidate cached guild roles and conflicting pending reads.
     * Failure or cancellation can leave partial changes.
     * Refetch before deciding to replay
     *
     * @example
     * ```ts
     * import { type Client } from "@neontechspace/fluxerly/effect"
     * export function orderRoleDisplay(client: Client, guildId: string, roleId: string) {
     *     return client.roles.setHoistPositions(guildId, [{ id: roleId, hoistPosition: 0 }])
     * }
     * ```
     */
    setHoistPositions(
        guildId: string,
        positions: readonly RoleHoistPosition[],
        options?: AuditedRequestOptions,
    ): Effect.Effect<void, GuildOperationFailure>
    /**
     * Clear display-position assignments across the community, including roles above the bot.
     * Fluxer requires ManageRoles.
     * Permission hierarchy and hoist flags remain unchanged.
     * HTTP 204 succeeds with no value, not a role list.
     * Changes are not transactional and a failure can be partial.
     * Successful writes and writes with unknown outcomes invalidate cached guild roles.
     * Refetch to resolve an unknown outcome
     */
    resetHoistPositions(guildId: string, options?: AuditedRequestOptions): Effect.Effect<void, GuildOperationFailure>
}
