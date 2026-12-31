import type { ResultAsync } from "neverthrow"
import type { OperationOptions } from "#sdk/client"
import type { CancelledError, ConfigurationError } from "#sdk/errors"
import type { GuildVoiceState, VoiceState } from "#sdk/events"
import type { GuildOperationFailure, MemberReference } from "#sdk/guilds"
import type { SelfVoiceStateUpdate, UserVoiceStateUpdate } from "#sdk/stages"
import type { RtcRegion, VoiceFailure, VoiceJoinInput, VoiceServerUpdate, VoiceStateUpdateInput } from "#sdk/voice"
import type { RequestOptions, VoiceDisconnectAllOptions, VoiceJoinWaitOptions } from "./options.js"

/**
 * Send typed gateway voice signaling commands on the shard that owns a community or on shard 0 for private calls,
 * correlate voice grants and refusals, and inspect READY voice regions or the opt-in voice-state cache.
 * This namespace handles joining, leaving, disconnecting and updating voice state, paired with typed
 * `voiceServerUpdate` grants, `voiceSignal` peer relays, `voiceStateUpdate` observations and opcode 12 `gatewayError`
 * refusals while keeping `gateway.ignoredEvents: "auto"` active
 *
 * The SDK has no audio transport. Bots needing audio pass the typed `VoiceServerUpdate` grant to their own media client.
 * Fluxer is moving channels to a new voice system, whose servers need another media client: One that speaks QUIC and
 * DAVE version 2. Pass `fluxerVoice: true` when the bot has such a client, and check `fluxerVoice` on the grant to know
 * which system it is for. Without the option, a join to a channel on the new system fails with `VOICE_E2EE_REQUIRED`.
 * Voice-state caching is opt-in through `cache.voiceStates`. When disabled, cache lookup methods return `undefined` or
 * an empty list without making network requests
 *
 * Commands share the target shard's outbound gateway pacing (at most 500 paced commands per rolling 60 seconds per
 * session, with up to 500 waiting submissions per shard). Completion of `join`, `leave`, `leaveCall`, `disconnectAll`
 * and `updateState` means the opcode 4 frame was handed to the shard's connection, not that Fluxer admitted the bot to
 * the channel. Use `joinAndWait` to await the matching `VoiceServerUpdate` grant or `VOICE_*` / `STAGE_*` refusal.
 * Use `fetchSelfState`, `fetchUserState`, `updateSelfState` and `updateUserState` for REST voice-state reads and
 * stage speaker or hand-raise updates
 *
 * @category Client and lifecycle
 */
export interface Voice {
    /**
     * Request joining a community voice channel or private call by sending an opcode 4 Voice State Update on the
     * community's owning shard, or on shard 0 when `guildId` is `null`.
     * Subscribe to `voiceServerUpdate`, `voiceStateUpdate` and `gatewayError` before calling so the voice grant,
     * voice state or refusal cannot be missed. Automatic `gateway.ignoredEvents: "auto"` keeps `VOICE_SERVER_UPDATE`,
     * so post-connect `waitFor("voiceServerUpdate")` works without a pre-connect listener, while `voiceStateUpdate` and
     * `voiceSignal` handlers should still be registered before connecting.
     * Community joins require `guildId` and `channelId` as positive canonical decimal IDs no greater than
     * 9223372036854775807. Private-call joins pass `guildId: null` and a positive canonical decimal `channelId`.
     * Omitted `selfMute` and `selfDeaf` default to false, while `selfVideo`, `selfStream`, `isMobile`,
     * `viewerStreamKeys`, paired `latitude` / `longitude`, `p2p` and `fluxerVoice` are sent only when supplied.
     * This command does not write to the voice-state cache directly (Fluxer's resulting VOICE_STATE_UPDATE updates an enabled cache) and opens no media connection.
     * Completion means the frame was handed to the target shard's connection, not that Fluxer admitted the join: A
     * refused join arrives as an opcode 12 `gatewayError` event with codes such as `VOICE_PERMISSION_DENIED` or
     * `VOICE_CHANNEL_FULL`.
     * Fails with `VoiceError` reason `input` for invalid arguments, unpaired coordinates or unknown keys, `notOwned`
     * when the target shard (including shard 0 for private calls) is not run by this client, `notReady` when the
     * target shard is not Connected or disconnects before sending, and `busy` when 500 paced commands are already
     * waiting on that shard. Fails with `ClientClosedError` when the client is closing or closed. None of those
     * failures send a frame to Fluxer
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
     * Join a community voice channel or private call (`guildId: null`, routed on shard 0) and wait for Fluxer's
     * matching `VoiceServerUpdate` connection grant.
     * Concurrent `joinAndWait` calls on the same shard are serialized so uncorrelated opcode 12 refusals never fail
     * another join, and waiting in the shard queue counts toward `options.timeoutMs`.
     * When Fluxer answers a join to a busy stage with `VOICE_JOIN_QUEUED`, this call sends the same join again after
     * `retryAfterMs` plus a random delay of up to 250 ms, as often as needed until `options.timeoutMs` expires, so the
     * caller sends no retry. Other joins on the same shard run during that wait. Fluxer keeps the place in line for 30
     * seconds past `retryAfterMs`, so a new call soon after a timeout continues from it.
     * Active join listeners for `voiceServerUpdate`, `voiceJoinQueued`, opcode 12 `gatewayError` refusals and shard
     * disconnects are registered before sending opcode 4 and torn down on every exit path, including grants, refusals,
     * timeouts, disconnects, closure and cancellation. A lightweight passive shard watcher stays while an earlier join
     * on the shard is unanswered: One that expired or was cancelled after sending opcode 4 (including when a deferred
     * refusal is reported at `options.timeoutMs`), or one sent by `join` or `updateState`. It is detached once the last of those joins is answered or, 30 seconds after it was sent, with
     * the next voice event, and at once when the shard disconnects or the client closes. A join waiting to be sent
     * again after `VOICE_JOIN_QUEUED` was answered and leaves no watcher.
     * Automatic `gateway.ignoredEvents: "auto"` keeps `VOICE_SERVER_UPDATE` and `VOICE_JOIN_QUEUED`, so this call
     * works without pre-registering a voice listener.
     * Fails with `VoiceError` reason `input`, `notOwned`, `notReady` or `busy` before sending.
     * Fails with `refused` (with `gatewayErrorCode`) on a `VOICE_*` or `STAGE_*` opcode 12 refusal on the target shard
     * after sending, `timeout` when `options.timeoutMs` (default 15,000 ms) expires while queued or waiting for a
     * response, or `connectionLost` when the target shard leaves Connected after sending. A refusal names no channel,
     * so one arriving while an earlier join on the same shard is still unanswered is deferred until the answers
     * that follow show whose it was. It is reported as `refused` at the latest when `options.timeoutMs` expires or when
     * Fluxer no longer answers the earlier join. Earlier joins are timed-out or cancelled `joinAndWait` calls
     * and joins or channel moves sent by `join` and `updateState`, each for at most 30 seconds. An `updateState` call
     * that keeps the channel counts as well when this client did not see the grant for its `connectionId`.
     * A grant from `join` to the same channel also resolves this call. A repeated call to the channel of a timed-out
     * one leaves the first grant to that call and waits for its own, but returns the first after three seconds without
     * another, because Fluxer can answer both with one grant.
     * Fails with `ClientClosedError` when the client closes. No media connection is opened by the SDK
     *
     * @remarks
     * Cancellation through `options.signal` withdraws an unsent command or stops waiting, tears down active join
     * listeners and returns `CancelledError`, retaining only the passive shard watcher when an opcode 4 was sent and
     * not yet answered. A malformed signal returns `ConfigurationError` before anything is
     * queued. Unexpected failures reject with `SdkDefect`
     */
    joinAndWait(
        input: VoiceJoinInput,
        options?: VoiceJoinWaitOptions,
    ): ResultAsync<VoiceServerUpdate, VoiceFailure | CancelledError | ConfigurationError>

    /**
     * Request leaving voice in a community by sending an opcode 4 Voice State Update with `channel_id: null`,
     * `self_mute: false` and `self_deaf: false` on the community's owning shard.
     * Sending without a `connectionId` disconnects every voice connection the current session holds in that community.
     * Use `updateState` with `channelId: null` and a specific `connectionId` to disconnect only one connection,
     * `leaveCall` to disconnect one private call connection, or `disconnectAll` to disconnect every voice connection on
     * a shard.
     * The `guildId` argument must be a positive canonical decimal ID no greater than 9223372036854775807.
     * This command does not write to the voice-state cache directly (Fluxer's resulting VOICE_STATE_UPDATE updates an enabled cache) and closes no media connection.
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
     * Request leaving one private call connection by sending an opcode 4 Voice State Update with `guild_id: null`,
     * `channel_id: null`, `connection_id`, `self_mute: false` and `self_deaf: false` on shard 0.
     * The `connectionId` argument must be a non-empty well-formed Unicode string of at most 64 code points.
     * This command does not write to the voice-state cache directly (Fluxer's resulting VOICE_STATE_UPDATE updates an
     * enabled cache) and closes no media connection.
     * Completion means the frame was handed to shard 0's connection, not that Fluxer finished disconnecting.
     * Fails with `VoiceError` reason `input`, `notOwned` (when this client does not run shard 0), `notReady` or `busy`,
     * or `ClientClosedError` when the client is closing or closed. None of those failures send a frame to Fluxer
     *
     * @remarks
     * Cancellation through `options.signal` withdraws a command still waiting for the pacing budget and returns
     * `CancelledError`, releasing its queue capacity at once. A malformed signal returns `ConfigurationError` before
     * anything is queued. Unexpected failures reject with `SdkDefect`
     */
    leaveCall(
        connectionId: string,
        options?: OperationOptions,
    ): ResultAsync<void, VoiceFailure | CancelledError | ConfigurationError>

    /**
     * Request disconnecting every voice connection held on one shard or across every ready local shard by sending
     * opcode 4 with `guild_id: null`, `channel_id: null`, `self_mute: false` and `self_deaf: false`.
     * Pass `options.shardId` to target one specific local shard, or omit it to send the disconnect command on every
     * currently Connected local shard (failing with `notReady` when no local shard is Connected).
     * This command does not write to the voice-state cache directly (Fluxer's resulting VOICE_STATE_UPDATE dispatches
     * update an enabled cache) and closes no media connections.
     * Fails with `VoiceError` reason `input`, `notOwned`, `notReady` or `busy`, or `ClientClosedError` when the client
     * is closing or closed
     *
     * @remarks
     * Cancellation through `options.signal` withdraws unsent commands waiting for the pacing budget and returns
     * `CancelledError`. A malformed signal returns `ConfigurationError` before anything is queued. Unexpected failures
     * reject with `SdkDefect`
     */
    disconnectAll(
        options?: VoiceDisconnectAllOptions,
    ): ResultAsync<void, VoiceFailure | CancelledError | ConfigurationError>

    /**
     * Send an opcode 4 Voice State Update on the community's owning shard, or on shard 0 when `guildId` is `null`, to
     * join, move, toggle self flags, update viewed streams or disconnect.
     * Pass `channelId` as a positive canonical decimal ID to join or move, or `null` to disconnect.
     * Pass `connectionId` to target an existing voice connection rather than opening a new connection or disconnecting
     * every session connection in the community (or on shard 0 when `guildId` is `null`).
     * Omitted `selfMute` and `selfDeaf` default to false, while `selfVideo`, `selfStream`, `isMobile`,
     * `viewerStreamKeys`, paired `latitude` / `longitude`, `p2p` and `fluxerVoice` are sent only when supplied.
     * This command does not write to the voice-state cache directly (Fluxer's resulting VOICE_STATE_UPDATE updates an enabled cache) and manages no media connection.
     * Completion means the frame was handed to the target shard's connection, not that Fluxer applied the update: A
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

    /**
     * Read the frozen list of voice regions advertised in the latest gateway READY payload, without a request.
     * Returns an empty list until a READY payload supplies a valid `rtc_regions` array.
     * A later READY with a valid list replaces the snapshot, while a missing or malformed one keeps the previous
     * snapshot.
     * This lookup never fails
     *
     * @remarks
     * Returns the value synchronously
     */
    getRegions(): readonly RtcRegion[]

    /**
     * Look up one cached voice connection by community ID (or `null` for private calls) and connection ID, without a
     * request.
     * Returns `undefined` when `cache.voiceStates` is disabled, the client is closed, or no unexpired entry is retained
     * for that pair.
     * One user can hold several voice connections in a channel, 5 by default and up to 100 where the channel allows it,
     * each identified by its own `connectionId` of 1 through 32 Unicode code points.
     * Invalid IDs fail locally as input errors
     *
     * @remarks
     * Returns the value synchronously and throws `VoiceError` with reason `input` for invalid IDs
     */
    getState(guildId: string | null, connectionId: string): VoiceState | undefined

    /**
     * Look up every unexpired cached voice connection in one community, without a request.
     * Returns an empty frozen list when `cache.voiceStates` is disabled, the client is closed, or no voice connections
     * are cached for that community.
     * Invalid IDs fail locally as input errors
     *
     * @remarks
     * Returns the value synchronously and throws `VoiceError` with reason `input` for an invalid community ID
     */
    getGuildStates(guildId: string): readonly GuildVoiceState[]

    /**
     * Look up every unexpired cached voice connection currently in one community voice, stage or private-call channel,
     * without a request. Pass `guildId` as `null` for a direct-message or group-DM call channel.
     * Returns an empty frozen list when `cache.voiceStates` is disabled, the client is closed, or no voice connections
     * are cached for that channel.
     * Invalid IDs fail locally as input errors
     *
     * @remarks
     * Returns the value synchronously and throws `VoiceError` with reason `input` for invalid IDs
     */
    getChannelStates(guildId: string | null, channelId: string): readonly VoiceState[]

    /**
     * Look up every unexpired cached voice connection held by one user in one community, or across private calls when
     * `guildId` is `null`, without a request.
     * Fluxer allows several simultaneous voice connections per user and channel, so this returns a frozen list.
     * Returns an empty frozen list when `cache.voiceStates` is disabled, the client is closed, or no voice connections
     * are cached for that user.
     * Invalid IDs fail locally as input errors
     *
     * @remarks
     * Returns the value synchronously and throws `VoiceError` with reason `input` for invalid IDs
     */
    getUserStates(guildId: string | null, userId: string): readonly VoiceState[]

    /**
     * Return whether the enabled voice-state cache currently holds a synced snapshot for one community, without a
     * request.
     * Returns false when `cache.voiceStates` is disabled, the client is closed, or no synced voice-state list has been
     * received for that community since the latest session start or invalidation.
     * A synced list can still miss people: When the bot gains access to a voice channel, Fluxer sends no voice states for
     * those already in it. The cache lists each of them after their next voice change
     * An invalid community ID fails locally as an input error
     *
     * @remarks
     * Returns the value synchronously and throws `VoiceError` with reason `input` for an invalid community ID
     */
    isGuildSynced(guildId: string): boolean

    /**
     * Fetch the bot's own current voice state in a community over HTTP without requiring a gateway connection.
     * Returns a frozen GuildVoiceState snapshot.
     * Fails with `GuildOperationError` and `apiError.code` `unknownVoiceState` (HTTP 404) when the bot is not
     * connected to voice in that community, or `unknownResource` when the community does not exist or the bot is not a
     * member.
     * Rejects `auditReason` and does not write to the voice-state cache
     */
    fetchSelfState(
        guildId: string,
        options?: RequestOptions,
    ): ResultAsync<GuildVoiceState, GuildOperationFailure | CancelledError | ConfigurationError>

    /**
     * Fetch another member's current voice state in a community over HTTP without requiring a gateway connection.
     * Returns a frozen GuildVoiceState snapshot.
     * Fails with `GuildOperationError` and `apiError.code` `unknownVoiceState` (HTTP 404) when the member is not
     * connected to voice or is in a channel where the bot lacks ViewChannel or Connect.
     * Fluxer also limits lookups of other members to 10 per minute per community unless the bot has MuteMembers,
     * MoveMembers or ModerateStage in the community.
     * Rejects `auditReason` and does not write to the voice-state cache
     */
    fetchUserState(
        target: MemberReference,
        options?: RequestOptions,
    ): ResultAsync<GuildVoiceState, GuildOperationFailure | CancelledError | ConfigurationError>

    /**
     * Update the bot's own stage voice state in a community over HTTP to raise or lower a hand, accept or decline an
     * invite to speak, or move between the audience and speakers.
     * With MuteMembers or ModerateStage on the stage channel, `suppress: false` makes the bot a speaker. Without
     * either, `suppress: false` accepts an open invite and changes nothing otherwise. Setting a non-null
     * `requestToSpeakTimestamp` requires RequestToSpeak and a live stage to raise a hand, or declines an open invite on
     * a live stage.
     * Fails with `GuildOperationError` for invalid input, missing permissions, `stageChannelRequired`,
     * `unknownStageInstance`, `userNotInStage`, `stageSpeakersFull`, `stageRequestQueueFull` or
     * `requestToSpeakTimestampInvalid`.
     * Rejects `auditReason` and does not write to the voice-state cache
     */
    updateSelfState(
        guildId: string,
        input: SelfVoiceStateUpdate,
        options?: RequestOptions,
    ): ResultAsync<void, GuildOperationFailure | CancelledError | ConfigurationError>

    /**
     * Update another member's stage voice state in a community over HTTP to invite them to speak (with or without a
     * raised hand), promote a bot to speaker, move a speaker to the audience, or dismiss a raised hand or open invite.
     * Fluxer requires MuteMembers or ModerateStage on the stage channel.
     * Fails with `GuildOperationError` for invalid input, missing permissions, `stageChannelRequired`,
     * `userNotInStage`, `stageSpeakersFull` or `unknownResource`.
     * Rejects `auditReason` and does not write to the voice-state cache
     */
    updateUserState(
        target: MemberReference,
        input: UserVoiceStateUpdate,
        options?: RequestOptions,
    ): ResultAsync<void, GuildOperationFailure | CancelledError | ConfigurationError>
}
