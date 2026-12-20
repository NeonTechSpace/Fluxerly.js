import type { ResultAsync } from "neverthrow"
import type { OperationOptions } from "#sdk/client"
import type { CancelledError, ConfigurationError } from "#sdk/errors"
import type {
    ForumUnreadsRequest,
    GatewayBotInfo,
    GatewayOperationFailure,
    GatewayReadyInfo,
    GatewaySendFailure,
    GuildSubscriptionsInput,
} from "#sdk/gateway"
import type { RequestOptions } from "./options.js"

/**
 * Read bot gateway guidance from Fluxer and send gateway commands that have no SDK method on this client's ready shards.
 * Sending commands is an advanced escape hatch: The SDK validates the frame locally but does not know the command's meaning,
 * and Fluxer closes the connection, ending the client, for commands it rejects.
 * Observe dispatch replies to these commands through the raw event, subscribing before sending.
 * The raw event receives only opcode 0 dispatches. Observe an opcode 12 Gateway Error reply through `client.on("gatewayError", ...)` instead
 *
 * @category Client and lifecycle
 */
export interface GatewayCommands {
    /**
     * Fetch live gateway connection guidance from GET /gateway/bot for this bot token.
     * No gateway connection is required. The GET uses shared request limits, the client's default deadline
     * (rest.defaultTimeoutMs, 30,000 ms unless configured) and at most two transient read retries.
     * The frozen result holds the gateway WebSocket URL, recommended shard count and session start limit values without
     * caching, because all three describe live server state.
     * The timeoutMs option bounds this read only and does not change the gateway startup deadline.
     * Cancelling it affects only this read and never changes connection state
     *
     * @remarks
     * Input, HTTP and malformed-response failures return GatewayOperationError. Closure returns ClientClosedError.
     * Abort waits for cleanup and returns CancelledError. A malformed signal returns ConfigurationError before anything
     * is sent. Unexpected failures reject with SdkDefect
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * export async function gatewayBotExample(client: Client) {
     *     const info = await client.gateway.fetchBot()
     *     return info.isErr() ? info : { url: info.value.url, shards: info.value.shards }
     * }
     * ```
     */
    fetchBot(
        options?: RequestOptions,
    ): ResultAsync<GatewayBotInfo, GatewayOperationFailure | CancelledError | ConfigurationError>

    /**
     * Send one command frame { op, d } on a Connected local shard.
     * The data is copied through JSON encoding when the operation starts, so later changes to it have no effect, and the
     * encoded frame must be at most 16,384 UTF-8 bytes. Fluxer instances older than October 2026 allow 4,096 bytes and close the
     * connection for a larger frame with 4002, which stops the shard. Undefined data is invalid. Pass null instead.
     * Data JSON cannot encode, such as a cycle or a BigInt, fails with reason input.
     * Heartbeat, Identify, Resume, reserved and server-only opcodes fail with reason reserved.
     * Commands share the shard's outbound pacing with presence and request commands: At most 500 paced commands per
     * rolling 60 seconds per session, sent in call order. The send history is kept across a Resume in the same running
     * client and cleared for a fresh Identify. A session loaded from a SessionStore after a restart starts with an
     * empty history.
     * Heartbeats, Identify and Resume are never delayed. At most 500 gateway.send commands may wait per shard, and
     * further submissions fail with reason busy until transmission or cancellation releases queue capacity.
     * Completion means the frame was handed to the connection, not that Fluxer received or accepted it.
     * A sent Request Guild Members command, opcode 8, counts toward the 12 member requests that members.iterateChunks
     * allows this client in any 11 seconds, or the children of one supervisor together, but this method never refuses one
     * for that limit.
     * Fluxer answers an opcode it does not define, missing data or invalid command fields with close code 4001 or 4002.
     * The SDK treats both as permanent, so the client ends. Data must match Fluxer's command schema exactly.
     * Observe dispatch replies through the raw event, which receives every opcode 0 dispatch the session accepts.
     * An opcode 12 Gateway Error never reaches raw. Observe it through `client.on("gatewayError", ...)` instead, and
     * observe other non-dispatch frames through a custom transport.webSocket without logging credentials or complete payloads.
     * A shard that loses its connection before sending fails a waiting command with reason notReady, and the SDK never
     * replays it after reconnecting. Each sent command is logged at Debug with code gateway.commandSent
     *
     * @remarks
     * Cancellation through options.signal withdraws a command that is still waiting for the pacing budget and returns
     * CancelledError. Withdrawal immediately releases its local queue capacity.
     * A command already handed to the connection cannot be withdrawn.
     * A malformed signal returns ConfigurationError before anything is queued. A throw from the data's own getters or
     * toJSON rejects with SdkDefect code application.defect and the thrown value as its cause.
     * Other unexpected failures reject with SdkDefect
     *
     * @example
     * ```ts
     * import type { Client, RawDispatch } from "@neontechspace/fluxerly"
     * // Commands with an SDK method, such as community counts through client.guilds.fetchCounts, use that method instead
     * export async function sendCustomCommand(
     *     client: Client,
     *     command: { op: number; data: unknown; replyType: string },
     *     onReply: (reply: RawDispatch) => void,
     * ) {
     *     // Subscribe before sending so the raw reply cannot be missed
     *     const replies = client.on("raw", (dispatch) => {
     *         if (dispatch.t === command.replyType) onReply(dispatch)
     *     })
     *     try {
     *         const result = await client.gateway.send(0, command.op, command.data)
     *         if (result.isErr()) replies.close()
     *         // Close the returned subscription once the reply has arrived
     *         return result.map(() => replies)
     *     } catch (error) {
     *         replies.close()
     *         throw error
     *     }
     * }
     * ```
     */
    send(
        shardId: number,
        op: number,
        d: unknown,
        options?: OperationOptions,
    ): ResultAsync<void, GatewaySendFailure | CancelledError | ConfigurationError>

    /**
     * Request unread message counts for 1 through 40 unique posts in a forum or media channel by sending opcode 28
     * Request Forum Unreads on the community's owning shard.
     * Subscribe to `forumUnreads` before calling so Fluxer's FORUM_UNREADS reply cannot be missed. Automatic
     * `gateway.ignoredEvents: "auto"` keeps `FORUM_UNREADS` enabled so post-connect requests work without a
     * pre-connect listener.
     * Fluxer silently rate-limits this opcode to 5 requests per 5,000 ms and caps returned counts at 25.
     * Validates IDs, post uniqueness, count bounds and the 16,384-byte client payload ceiling locally before sending.
     * Fails with `GatewaySendError` reason `input`, `notOwned`, `notReady` or `busy`, or `ClientClosedError` when
     * closed
     *
     * @remarks
     * Cancellation through `options.signal` withdraws an unsent command and returns `CancelledError`. A malformed
     * signal returns `ConfigurationError` before anything is queued. Unexpected failures reject with `SdkDefect`
     */
    requestForumUnreads(
        input: ForumUnreadsRequest,
        options?: OperationOptions,
    ): ResultAsync<void, GatewaySendFailure | CancelledError | ConfigurationError>

    /**
     * Update per-community gateway subscriptions by sending opcode 14 Lazy Request across all twelve Fluxer
     * subscription fields (`active`, `sync`, `syncNonce`, `typing`, `memberListChannels`, `memberListOps`, `members`,
     * `focusedChannelId`, `threads`, `threadMemberLists`, `stageAudience` and `stageWatch`).
     * Validates all upstream Fluxer bounds locally before routing each community to its owning shard.
     * Member lists allow up to 50 channels and 10 ranges per channel, and stage audience lists allow 1 stage channel
     * and up to 3 ranges, with each range satisfying `0 <= start <= end <= 100,000` and `end - start <= 99`.
     * Pass `{ [channelId]: [] }` inside `memberListChannels` or `stageAudience` to unsubscribe from a channel. Passing
     * an empty map `{}` is rejected locally as an input error.
     * Communities also cap explicit members at 1,000, thread member lists at 10, watched stages at 2 and the encoded
     * frame at 16,384 bytes.
     * Only visiting user sessions use `focusedChannelId`. It has no effect on bots. Pass one channel or public
     * thread ID or a list. The SDK sends the first two distinct IDs in order. Pass `null` or `[]` to clear focus.
     * Subscribe to `guildMemberListUpdate`, `threadMemberListUpdate`, `stageAudienceListUpdate` or `guildSync` to
     * receive decoded replies. Automatic `gateway.ignoredEvents: "auto"` keeps those four dispatches enabled.
     * Verifies ownership and readiness of every referenced shard before handing any frame to a socket.
     * Fails with `GatewaySendError` reason `input`, `notOwned`, `notReady` or `busy`, or `ClientClosedError` when
     * closed
     *
     * @remarks
     * Cancellation through `options.signal` withdraws an unsent command and returns `CancelledError`. A malformed
     * signal returns `ConfigurationError` before anything is queued. Unexpected failures reject with `SdkDefect`
     */
    updateSubscriptions(
        subscriptions: GuildSubscriptionsInput,
        options?: OperationOptions,
    ): ResultAsync<void, GatewaySendFailure | CancelledError | ConfigurationError>

    /**
     * Read the frozen READY metadata snapshot for a local shard, without a request.
     * When `shardId` is omitted, reads shard 0 when owned, otherwise the sole owned shard when this client runs one
     * shard.
     * Returns `undefined` before READY arrives, after a session reset or reshard before the next READY, for a shard
     * this client does not run, or when the client is closing or closed.
     * Session credentials are intentionally excluded from `GatewayReadyInfo` (use `getSessionId` only when the
     * sensitive session ID is required).
     * An invalid `shardId` (not a non-negative safe integer) fails locally with `ConfigurationError`
     *
     * @remarks
     * Returns the value synchronously and throws `ConfigurationError` for an invalid `shardId`
     */
    getReadyInfo(shardId?: number): GatewayReadyInfo | undefined

    /**
     * Read the current gateway session ID for a local shard, without a request.
     * When `shardId` is omitted, reads shard 0 when owned, otherwise the sole owned shard when this client runs one
     * shard.
     * Returns `undefined` before READY arrives, when the shard has no resumable session, for a shard this client does
     * not run, or when the client is closing or closed.
     * The returned session ID is a sensitive credential that allows resuming the gateway session, so keep it out of
     * logs and diagnostics.
     * An invalid `shardId` (not a non-negative safe integer) fails locally with `ConfigurationError`
     *
     * @remarks
     * Returns the value synchronously and throws `ConfigurationError` for an invalid `shardId`
     */
    getSessionId(shardId?: number): string | undefined
}
