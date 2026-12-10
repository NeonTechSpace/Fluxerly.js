import type { ChannelPermissions, PermissionInput, PermissionTarget, RolePermissionInput } from "#sdk/permissions"
import type { ResultAsync } from "neverthrow"
import type { ChannelOperationFailure } from "#sdk/channels"
import type { AuthoritySnapshot, AuthoritySnapshotInput } from "#sdk/client"
import type { GuildOperationFailure, MemberReference } from "#sdk/guilds"
import type { CancelledError, ConfigurationError } from "#sdk/errors"
import type { RequestOptions, PermissionFetchOptions } from "./options.js"

/**
 * Calculate permission flags from supplied data or fresh reads.
 * A permission value alone does not determine channel visibility, role hierarchy, timeouts or authorization for an action
 *
 * @category Roles and permissions
 */
export interface PermissionHelpers {
    /**
     * Calculate permission flags from supplied guild, member, role and optional channel data.
     * No request or cache read is made, and connection state is irrelevant, including after client shutdown.
     * The bigint result ranges from 0n through 18_446_744_073_709_551_615n and preserves unknown flags.
     * Community owner or base Administrator gets all flags.
     * Otherwise the calculation applies everyone, combined roles, then member overwrites.
     * For non-administrators in a typed channel, inapplicable channel bits are cleared to match Fluxer: Stage channels
     * clear Speak, UseVad, PrioritySpeaker and DeafenMembers, non-stage channels other than Category clear
     * RequestToSpeak and ModerateStage, and Category channels keep every bit.
     * Only the target channel's stored overwrites are used, not its parent category's.
     * A thread uses the overwrites of the parentChannel supplied with it, then grants SendMessages exactly when
     * SendMessagesInThreads is granted, as Fluxer does. A thread without its parentChannel, or with any other channel as
     * parentChannel, is rejected.
     * Missing or inconsistent input is misuse and throws GuildOperationError for permissions.calculate with reason input in both APIs.
     * A timed-out member keeps its permission bits, but Fluxer blocks sending messages, editing and publishing the member's
     * own messages, reacting, uploading, typing, changing the member's own nickname, writing in threads and joining voice,
     * so check members.timeoutState as well
     *
     * @remarks
     * Returns the value synchronously.
     * Unexpected failures throw SdkDefect
     */
    calculate(input: PermissionInput): bigint
    /**
     * Calculate permission flags granted by a community role set (including the implicit everyone role) without
     * requiring a GuildMember snapshot.
     * No request or cache read is made, and connection state is irrelevant, including after client shutdown.
     * The bigint result ranges from 0n through 18_446_744_073_709_551_615n and preserves unknown flags.
     * Base Administrator grants all flags. Otherwise the calculation applies everyone and combined role overwrites for
     * an optional channel or thread with its parentChannel, clearing inapplicable channel bits to match Fluxer.
     * Missing or inconsistent input is misuse and throws GuildOperationError for permissions.calculate with reason
     * input in both APIs
     *
     * @remarks
     * Returns the value synchronously.
     * Unexpected failures throw SdkDefect
     */
    calculateForRoles(input: RolePermissionInput): bigint
    /**
     * Fetch guild, member, role and optional channel data, then calculate their permission flags.
     * Use fetchChannels for every channel of a community.
     * No gateway connection is needed, and by default every observation is read fresh without consulting a cache.
     * Set `preferCache` to take each observation from an enabled cache when it is there and fetch only what is missing.
     * A cached channel without its overwrite list is fetched, and so are all roles when any needed role is not cached.
     * Cached observations reflect the last applied gateway events, which can differ from Fluxer, and they can come from
     * different moments.
     * Cached entries stay while a shard can resume and are cleared when a new session starts, after which they are fetched.
     * Use the default right before an action where a stale grant matters. With caches disabled, `preferCache` behaves as the default.
     * A thread channel adds a read of its parent channel, and the result follows Fluxer's thread rule as in calculate.
     * Underlying fetches can enter enabled caches, but the calculated result is not cached.
     * The underlying reads are separate observations, so the result does not guarantee a later action will succeed.
     * The default deadline, rest.defaultTimeoutMs (30,000 ms unless configured), covers the helper's reads, including queueing and retries. Required cleanup is awaited and can finish after the deadline.
     * Only fetches count toward it, so reads served by a cache need no time.
     * Invalid target, deadline or a `preferCache` that is not a boolean fails with permissions.fetch reason input.
     * Resource errors keep their GuildOperationError or ChannelOperationError.
     * A channel from another community fails instead of mixing guild data, and so does a channel other than a thread that
     * Fluxer sends without its permission overwrite list, with permissions.fetch reason response, outcome unknown, details.read
     * and details.channelId.
     * Client closure fails with ClientClosedError. Its outcome is notDispatched when the client closes before a read is
     * sent or during a cache lookup, including when every observation is cached, rejected while a read waits out a 429
     * before its retry, and unknown with details.read while a read is in flight
     */
    fetch(
        target: PermissionTarget,
        options?: PermissionFetchOptions,
    ): ResultAsync<bigint, GuildOperationFailure | ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch one member's permission flags in every channel of a community, such as to see what the bot can do in each
     * channel. Pass the bot's own ID as `userId`, which `client.users.getSelf()` returns once the bot has connected.
     * It reads the guild, the member, the role list and the channel list once each, always fresh, then calculates each
     * channel locally the same way as calculate and fetch, so the community owner and an Administrator get every flag.
     * That is four reads for the whole community, where fetch with a `channelId` takes up to four per channel.
     * Returns a frozen array of frozen `{ channel, permissions }` entries, in the order Fluxer lists the channels.
     * Fluxer lists only the channels the bot can view, so a channel that only the member can view is missing.
     * Threads and forum posts are not listed, so call fetch with a thread's ID for one.
     * The reads happen at different moments, so the result does not guarantee that a later action will succeed. It
     * ignores timeouts and role hierarchy, and a channel's bits do not prove that the member can view it.
     * The reads can fill enabled caches, but the result itself is not cached. Unlike fetch, it has no `preferCache`,
     * because no cache holds a complete channel list.
     * The default deadline, rest.defaultTimeoutMs (30,000 ms unless configured), covers the call's reads, including queueing
     * and retries. Required cleanup is awaited and can finish after the deadline.
     * An invalid target or deadline fails with permissions.fetchChannels reason input.
     * Errors from the reads keep their GuildOperationError or ChannelOperationError.
     * A listed channel that Fluxer sends without its permission overwrites fails with permissions.fetchChannels reason
     * response, outcome unknown, details.read and details.channelId, as in fetch.
     * Client closure fails with ClientClosedError. Its outcome is notDispatched when the client closes before a read is
     * sent, rejected while a read waits out a 429 before its retry, and unknown with details.read while a read is in flight
     *
     * @example
     * ```ts
     * import { ChannelType, permissionBits, type Client } from "@neontechspace/fluxerly"
     *
     * // These channel types accept ordinary messages, and their current permission bits allow sending.
     * // Forum and media channels need a new post instead. Fluxer still checks the final request
     * export async function sendableChannels(client: Client, guildId: string) {
     *     const botId = client.users.getSelf()?.id
     *     if (botId === undefined) return []
     *     const result = await client.permissions.fetchChannels({ guildId, userId: botId })
     *     if (result.isErr()) throw result.error
     *     return result.value
     *         .filter(({ channel, permissions }) =>
     *            (channel.type === ChannelType.Text ||
     *                channel.type === ChannelType.Voice ||
     *                channel.type === ChannelType.Announcement) &&
     *            permissionBits.hasAll(permissions, ["ViewChannel", "SendMessages"]),
     *        )
     *         .map(({ channel }) => channel.id)
     * }
     * ```
     */
    fetchChannels(
        target: MemberReference,
        options?: RequestOptions,
    ): ResultAsync<
        readonly ChannelPermissions[],
        GuildOperationFailure | ChannelOperationFailure | CancelledError | ConfigurationError
    >
    /**
     * Load guild, role, actor, bot and optional target and channel snapshots in one coordinated pass and return their
     * calculated permission bits and optional role-hierarchy verdicts.
     * Pass `preferCache: true` in the input to reuse enabled guild, role, member and channel caches when present. When
     * cached roles omit any role held by the actor, bot or target member, the loader refreshes the community role list
     * once. When `channelId` names a thread, its parent channel is also loaded and used for thread permission rules.
     * Underlying fetches can enter enabled caches, while the combined snapshot itself is not cached.
     * The default deadline, rest.defaultTimeoutMs (30,000 ms unless configured), covers all remote reads together.
     * Underlying reads are separate point-in-time observations and do not guarantee a later action will succeed
     */
    fetchSnapshot(
        input: AuthoritySnapshotInput,
        options?: RequestOptions,
    ): ResultAsync<
        AuthoritySnapshot,
        GuildOperationFailure | ChannelOperationFailure | CancelledError | ConfigurationError
    >
}
