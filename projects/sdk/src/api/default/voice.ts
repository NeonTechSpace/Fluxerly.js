import type { ResultAsync } from "neverthrow"
import type { OperationOptions } from "#sdk/client"
import type { CancelledError, ConfigurationError } from "#sdk/errors"
import type { VoiceFailure, VoiceJoinInput, VoiceStateUpdateInput } from "#sdk/voice"

/**
 * Send typed gateway voice signaling commands on the shard that owns a community.
 * This namespace handles joining, leaving and updating voice state, paired with typed `voiceServerUpdate` grants,
 * `voiceSignal` peer relays, `voiceStateUpdate` observations and opcode 12 `gatewayError` refusals while keeping
 * `gateway.ignoredEvents: "auto"` active.
 * Built-in audio transport and playback are planned for Fluxer's own voice engine so bots avoid lock-in to a
 * temporary media layer. Bots needing audio today can pass the typed `VoiceServerUpdate` grant straight to their own
 * media client.
 * This is a pure gateway signaling namespace: No local voice-state cache is created, and `voiceStateUpdate`,
 * `voiceServerUpdate`, `voiceSignal` and `gatewayError` deliver server events directly.
 * Commands share the owning shard's outbound gateway pacing (at most 500 paced commands per rolling 60 seconds per
 * session, with up to 500 waiting submissions per shard). Completion means the opcode 4 frame was handed to the
 * shard's connection, not that Fluxer admitted the bot to the channel
 *
 * @category Client and lifecycle
 */
export interface Voice {
    /**
     * Request joining a community voice channel by sending an opcode 4 Voice State Update on the community's owning
     * shard.
     * Subscribe to `voiceServerUpdate`, `voiceStateUpdate` and `gatewayError` before calling so the voice grant,
     * voice state or refusal cannot be missed. Automatic `gateway.ignoredEvents: "auto"` keeps `VOICE_SERVER_UPDATE`,
     * so post-connect `waitFor("voiceServerUpdate")` works without a pre-connect listener, while `voiceStateUpdate` and
     * `voiceSignal` handlers should still be registered before connecting.
     * The `guildId` and `channelId` fields must be positive canonical decimal IDs no greater than 9223372036854775807.
     * Omitted `selfMute` and `selfDeaf` default to false, and `selfVideo` and `selfStream` are sent only when supplied.
     * No voice-state cache is updated and no media connection is opened.
     * Completion means the frame was handed to the owning shard's connection, not that Fluxer admitted the join: A
     * refused join arrives as an opcode 12 `gatewayError` event with codes such as `VOICE_PERMISSION_DENIED` or
     * `VOICE_CHANNEL_FULL`.
     * Fails with `VoiceError` reason `input` for invalid arguments or unknown keys, `notOwned` when the community
     * routes to a shard this client does not run, `notReady` when the owning shard is not Connected or disconnects
     * before sending, and `busy` when 500 paced commands are already waiting on that shard. Fails with
     * `ClientClosedError` when the client is closing or closed. None of those failures send a frame to Fluxer
     *
     * @remarks
     * Cancellation through `options.signal` withdraws a command still waiting for the pacing budget and returns
     * `CancelledError`, releasing its queue capacity at once. A command already handed to the connection cannot be
     * withdrawn. A malformed signal returns `ConfigurationError` before anything is queued. A throw from an input
     * getter rejects with `SdkDefect` code `application.defect` and the thrown value as its cause. Other unexpected
     * failures reject with `SdkDefect`
     *
     * @example
     * ```ts
     * import type { Client, GatewayErrorEvent, VoiceServerUpdate } from "@neontechspace/fluxerly"
     * type JoinOutcome =
     *     | { readonly kind: "grant"; readonly grant: VoiceServerUpdate }
     *     | { readonly kind: "refusal"; readonly refusal: GatewayErrorEvent }
     *     | { readonly kind: "closed" }
     *     | { readonly kind: "timeout" }
     * export async function joinVoiceChannel(client: Client, guildId: string, channelId: string) {
     *     const shardId = client.shardIdForGuild(guildId)
     *     const { promise: outcome, resolve: settle } = Promise.withResolvers<JoinOutcome>()
     *     const closeController = new AbortController()
     *     const grantSub = client.on("voiceServerUpdate", (grant) => {
     *         if (grant.guildId === guildId && grant.channelId === channelId) settle({ kind: "grant", grant })
     *     })
     *     const refusalSub = client.on("gatewayError", (refusal) => {
     *         if (shardId !== undefined && refusal.shardId !== shardId) return
     *         settle({ kind: "refusal", refusal })
     *     })
     *     const timer = setTimeout(() => settle({ kind: "timeout" }), 10_000)
     *     const closed = client.waitForClose({ signal: closeController.signal }).then(
     *         (result) => {
     *             if (result.isOk() || result.error._tag !== "CancelledError") settle({ kind: "closed" })
     *         },
     *         () => settle({ kind: "closed" }),
     *     )
     *     try {
     *         const joined = await client.voice.join({ guildId, channelId, selfDeaf: true })
     *         if (joined.isErr()) return { kind: "joinFailed" as const, error: joined.error }
     *         return await outcome
     *     } finally {
     *         clearTimeout(timer)
     *         closeController.abort()
     *         grantSub.close()
     *         refusalSub.close()
     *         await Promise.allSettled([grantSub.waitForClose(), refusalSub.waitForClose(), closed])
     *     }
     * }
     * ```
     */
    join(
        input: VoiceJoinInput,
        options?: OperationOptions,
    ): ResultAsync<void, VoiceFailure | CancelledError | ConfigurationError>

    /**
     * Request leaving voice in a community by sending an opcode 4 Voice State Update with `channel_id: null`,
     * `self_mute: false` and `self_deaf: false` on the community's owning shard.
     * Sending without a `connectionId` disconnects every voice connection the current session holds in that community.
     * Use `updateState` with `channelId: null` and a specific `connectionId` to disconnect only one connection.
     * The `guildId` argument must be a positive canonical decimal ID no greater than 9223372036854775807.
     * No voice-state cache is updated and no media connection is closed by the SDK.
     * Completion means the frame was handed to the owning shard's connection, not that Fluxer finished disconnecting.
     * Fails with `VoiceError` reason `input`, `notOwned`, `notReady` or `busy`, or `ClientClosedError` when the client
     * is closing or closed. None of those failures send a frame to Fluxer
     *
     * @remarks
     * Cancellation through `options.signal` withdraws a command still waiting for the pacing budget and returns
     * `CancelledError`, releasing its queue capacity at once. A malformed signal returns `ConfigurationError` before
     * anything is queued. Unexpected failures reject with `SdkDefect`
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * export function leaveVoiceChannel(client: Client, guildId: string) {
     *     return client.voice.leave(guildId)
     * }
     * ```
     */
    leave(
        guildId: string,
        options?: OperationOptions,
    ): ResultAsync<void, VoiceFailure | CancelledError | ConfigurationError>

    /**
     * Send an opcode 4 Voice State Update on the community's owning shard to join, move, toggle self flags or
     * disconnect.
     * Pass `channelId` as a positive canonical decimal ID to join or move, or `null` to disconnect.
     * Pass `connectionId` to target an existing voice connection rather than opening a new connection or disconnecting
     * every session connection in the community.
     * Omitted `selfMute` and `selfDeaf` default to false, and `selfVideo` and `selfStream` are sent only when supplied.
     * No voice-state cache is updated and no media connection is managed by the SDK.
     * Completion means the frame was handed to the owning shard's connection, not that Fluxer applied the update: A
     * refusal arrives as an opcode 12 `gatewayError` event.
     * Fails with `VoiceError` reason `input`, `notOwned`, `notReady` or `busy`, or `ClientClosedError` when the client
     * is closing or closed. None of those failures send a frame to Fluxer
     *
     * @remarks
     * Cancellation through `options.signal` withdraws a command still waiting for the pacing budget and returns
     * `CancelledError`, releasing its queue capacity at once. A malformed signal returns `ConfigurationError` before
     * anything is queued. A throw from an input getter rejects with `SdkDefect` code `application.defect` and the
     * thrown value as its cause. Other unexpected failures reject with `SdkDefect`
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * export function toggleSelfMute(
     *     client: Client,
     *     guildId: string,
     *     channelId: string,
     *     connectionId: string,
     *     selfMute: boolean,
     *     selfDeaf = true,
     * ) {
     *     return client.voice.updateState({ guildId, channelId, connectionId, selfMute, selfDeaf })
     * }
     * ```
     */
    updateState(
        input: VoiceStateUpdateInput,
        options?: OperationOptions,
    ): ResultAsync<void, VoiceFailure | CancelledError | ConfigurationError>
}
