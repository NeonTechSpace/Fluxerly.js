import type { ResultAsync } from "neverthrow"
import type { ChannelOperationFailure } from "#sdk/channels"
import type { CancelledError, ConfigurationError } from "#sdk/errors"
import type { StageInstance, StageInstanceCreate, StageInstanceEdit } from "#sdk/stages"
import type { AuditedRequestOptions, RequestOptions, StageInstanceDeleteOptions } from "./options.js"

/**
 * Start, inspect, update and end live stage instances in community stage channels over HTTP.
 * No gateway connection is needed for these REST calls. Fluxer rejects them with `stageChannelsUnavailable`
 * in communities with GuildFeatures.StageChannelsDisabled.
 * Stage channels are created and configured through `client.channels`, and participant speaker or hand-raise state
 * changes use `client.voice.updateSelfState` and `client.voice.updateUserState`
 *
 * @remarks
 * Requests share the client's REST scheduling and rate-limit ownership.
 * The default deadline, rest.defaultTimeoutMs (30,000 ms unless configured), covers capacity, rate-limit and retry waits.
 * Eligible reads retry transport and HTTP 500, 502, 503 or 504 failures at most twice.
 * Writes retry only confirmed HTTP 429 rejections.
 * Create, edit and delete accept an optional audit reason through AuditedRequestOptions. Read operations reject auditReason.
 * Expected failures return ChannelOperationError or ClientClosedError.
 * Abort returns CancelledError after cleanup.
 * Unexpected failures reject with SdkDefect
 *
 * @category Channels
 */
export interface Stages {
    /**
     * Start a live stage in a community stage channel and return its frozen StageInstance snapshot.
     * Fluxer requires ModerateStage, or ManageChannels, MuteMembers and MoveMembers together, on the stage channel,
     * and MentionEveryone when `sendStartNotification` is true.
     * Topic must contain 1 through 120 UTF-16 code units after Fluxer's normalization and is sent unchanged.
     * Fluxer currently accepts only StagePrivacyLevel.GuildOnly (2) and rejects Public (1) with
     * `stagePrivacyLevelUnsupported`.
     * Fails with `stageChannelRequired` for non-stage channels or `stageAlreadyOpen` when a stage is already live.
     * Supports `auditReason` through AuditedRequestOptions.
     * A lost or malformed response after dispatch can leave the stage started and is never resent automatically
     */
    create(
        input: StageInstanceCreate,
        options?: AuditedRequestOptions,
    ): ResultAsync<StageInstance, ChannelOperationFailure | CancelledError | ConfigurationError>

    /**
     * Fetch the live stage instance of a community stage channel as a frozen StageInstance snapshot.
     * Fluxer requires ViewChannel on the stage channel.
     * Fails with `unknownStageInstance` (HTTP 404) when no stage is currently live in the channel, or
     * `stageChannelRequired` when the channel is not a stage channel.
     * Does not populate any cache and rejects `auditReason`
     */
    fetch(
        channelId: string,
        options?: RequestOptions,
    ): ResultAsync<StageInstance, ChannelOperationFailure | CancelledError | ConfigurationError>

    /**
     * Update the topic or privacy level of a live stage instance and return the updated frozen StageInstance snapshot.
     * Fluxer requires ModerateStage, or ManageChannels, MuteMembers and MoveMembers together, on the stage channel.
     * Input must set at least one of `topic` or `privacyLevel`.
     * Fails with `unknownStageInstance` when no stage is currently live, or `stagePrivacyLevelUnsupported` for
     * StagePrivacyLevel.Public (1).
     * Supports `auditReason` through AuditedRequestOptions.
     * A lost or malformed response after dispatch can leave the change applied and is never resent automatically
     */
    edit(
        channelId: string,
        input: StageInstanceEdit,
        options?: AuditedRequestOptions,
    ): ResultAsync<StageInstance, ChannelOperationFailure | CancelledError | ConfigurationError>

    /**
     * End the live stage instance in a community stage channel.
     * Fluxer requires ModerateStage, or ManageChannels, MuteMembers and MoveMembers together, on the stage channel.
     * By default, speakers move to the audience without disconnecting participants. Set `options.disconnectAll` to true
     * to disconnect everyone currently in the stage channel.
     * Fails with `unknownStageInstance` when no stage is currently live.
     * Supports `auditReason` and `disconnectAll`.
     * A lost response after dispatch can leave the stage ended and is never resent automatically
     */
    delete(
        channelId: string,
        options?: StageInstanceDeleteOptions,
    ): ResultAsync<void, ChannelOperationFailure | CancelledError | ConfigurationError>
}
