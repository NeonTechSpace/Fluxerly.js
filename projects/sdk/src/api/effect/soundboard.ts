import type {
    GuildSoundboardSound,
    SoundboardPlayTarget,
    SoundboardSound,
    SoundboardSoundCreate,
    SoundboardSoundEdit,
    SoundboardSoundReference,
} from "#sdk/soundboard"
import type { ExpressionSourceGuild } from "#sdk/expressions"
import type * as Effect from "effect/Effect"
import type { GuildOperationFailure } from "#sdk/guilds"
import type { AuditedRequestOptions, RequestOptions } from "#sdk/client"

/**
 * List, add, edit, delete and play soundboard sounds.
 * Fluxer switches the soundboard on or off for a whole instance, and then for each community, which soundboard on the
 * guildCreate, guildSync and guildUpdate events tells. While it is off, the methods here fail with
 * GuildOperationError, HTTP 404 and apiError.code notFound, and no soundboard event arrives.
 * Methods return Effects and share guild HTTP concurrency limits, deadlines and GuildOperationError failures.
 * Reads retry eligible transient failures at most twice. Writes retry only confirmed 429 rejections, and unknown outcomes
 * may leave writes applied. Results are frozen snapshots and are not cached.
 * Effects start when executed, use the caller's services and await cleanup on interruption. Defects remain in Cause.
 * Closing clients fail with ClientClosedError
 *
 * @category Soundboard
 */
export interface Soundboard {
    /**
     * Fetch the sounds every account can use in every community, in Fluxer's order
     */
    fetchDefaults(options?: RequestOptions): Effect.Effect<readonly SoundboardSound[], GuildOperationFailure>
    /**
     * Fetch a community's sounds in Fluxer's order, without pagination. The bot must be a member of the community.
     * The creatorId is present only when the bot has Create Expressions or Manage Expressions
     */
    fetchAll(
        guildId: string,
        options?: RequestOptions,
    ): Effect.Effect<readonly GuildSoundboardSound[], GuildOperationFailure>
    /**
     * Fetch one of a community's sounds. The bot must be a member of the community
     */
    fetch(
        target: SoundboardSoundReference,
        options?: RequestOptions,
    ): Effect.Effect<GuildSoundboardSound, GuildOperationFailure>
    /**
     * Fetch the public presentation of the community that owns a sound: Its ID, name, icon hash and badges.
     * Fluxer answers only when the community is listed in discovery, even when the bot is a member of it. Otherwise the call
     * fails with GuildOperationError whose apiError.providerCode is UNKNOWN_GUILD
     */
    fetchSource(
        target: SoundboardSoundReference,
        options?: RequestOptions,
    ): Effect.Effect<ExpressionSourceGuild, GuildOperationFailure>
    /**
     * Add one MP3 or OGG file as a community sound and return it.
     * Inputs are copied when execution starts, and no file or address is read automatically.
     * Fluxer checks the audio format, the length of at most 5.2 seconds, permissions and the community's sound limit.
     * A write with an unknown outcome is not replayed
     */
    create(
        guildId: string,
        input: SoundboardSoundCreate,
        options?: AuditedRequestOptions,
    ): Effect.Effect<GuildSoundboardSound, GuildOperationFailure>
    /**
     * Change a sound's name, volume or emoji without replacing its audio. Omitted fields keep their value.
     * Setting either emoji field replaces the whole emoji.
     * Fluxer requires Create Expressions for a sound the bot added and Manage Expressions for any other
     */
    edit(
        target: SoundboardSoundReference,
        input: SoundboardSoundEdit,
        options?: AuditedRequestOptions,
    ): Effect.Effect<GuildSoundboardSound, GuildOperationFailure>
    /**
     * Delete a sound and its audio file, succeeding with no value after HTTP 204.
     * Fluxer requires Create Expressions for a sound the bot added and Manage Expressions for any other.
     * A missing target is an error, not proof of an earlier deletion
     */
    delete(
        target: SoundboardSoundReference,
        options?: AuditedRequestOptions,
    ): Effect.Effect<void, GuildOperationFailure>
    /**
     * Play a default or community sound for everyone in a voice channel or call the bot is connected to, succeeding after HTTP 204.
     * Fluxer sends the voiceChannelEffectSend event to everyone connected, the bot included, and each app plays the audio itself.
     * Without a completed voice connection of the bot in that channel, the call fails with apiError.code userNotInVoice.
     * A muted, deafened or suppressed bot gets missingPermissions, also when it deafened itself with selfDeaf, and a stage channel invalidChannelType.
     * Fluxer plays sounds only while everyone in the call is on its new voice system, so join with fluxerVoice set to true. Anywhere else this method fails with HTTP 404 and apiError.code notFound.
     * Fluxer accepts four sounds at once per bot and channel and then one every 1.25 seconds, and eight sounds in 10 seconds from everyone in a channel together
     */
    play(
        channelId: string,
        sound: SoundboardPlayTarget,
        options?: RequestOptions,
    ): Effect.Effect<void, GuildOperationFailure>
}
