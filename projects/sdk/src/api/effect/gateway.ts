import type * as Effect from "effect/Effect"
import type { RequestOptions } from "#sdk/client"
import type { GatewayBotInfo, GatewayOperationFailure, GatewaySendFailure } from "#sdk/gateway"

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
     * Input, HTTP and malformed-response failures use GatewayOperationError. Closure uses ClientClosedError.
     * Interruption and defects remain in the Cause
     *
     * @example
     * ```ts
     * import { Effect } from "effect"
     * import type { Client } from "@neontechspace/fluxerly/effect"
     * export const gatewayBotExample = (client: Client) =>
     *     Effect.map(client.gateway.fetchBot(), (info) => ({ url: info.url, shards: info.shards }))
     * ```
     */
    fetchBot(options?: RequestOptions): Effect.Effect<GatewayBotInfo, GatewayOperationFailure>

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
     * Interrupting the Effect withdraws a command that is still waiting for the pacing budget and immediately releases
     * its local queue capacity.
     * A command already handed to the connection cannot be withdrawn. A throw from the data's own getters or toJSON
     * dies with the thrown value, and other unexpected defects remain in the Effect cause
     *
     * @example
     * ```ts
     * import { Effect } from "effect"
     * import type { Client, RawDispatch } from "@neontechspace/fluxerly/effect"
     * // Commands with an SDK method, such as community counts through client.guilds.fetchCounts, use that method instead
     * export function sendCustomCommand(
     *     client: Client,
     *     command: { op: number; data: unknown; replyType: string },
     *     onReply: (reply: RawDispatch) => void,
     * ) {
     *     return Effect.gen(function* () {
     *         // Subscribe before sending so the raw reply cannot be missed. The enclosing Scope closes it
     *         const replies = yield* client.on("raw", (dispatch) =>
     *             Effect.sync(() => {
     *                 if (dispatch.t === command.replyType) onReply(dispatch)
     *             }),
     *         )
     *         yield* client.gateway.send(0, command.op, command.data)
     *         return replies
     *     })
     * }
     * ```
     */
    send(shardId: number, op: number, d: unknown): Effect.Effect<void, GatewaySendFailure>
}
