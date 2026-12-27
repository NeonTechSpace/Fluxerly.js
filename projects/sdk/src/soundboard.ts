/** Address one of a community's soundboard sounds by its owning community and sound ID.
 * A fetched community sound already contains these IDs and can be passed wherever this reference is accepted
 *
 * @category Soundboard
 */
export interface SoundboardSoundReference {
    /** Owning guild ID */
    readonly guildId: string
    /** Sound ID */
    readonly id: string
}

/** A soundboard sound's name, volume and emoji, without its audio.
 * Fluxer's default sounds have only these fields and belong to no community. The frozen snapshot does not update when a
 * sound changes. Build the address of the audio file with assets.soundboardSound
 *
 * @category Soundboard
 */
export interface SoundboardSound {
    /** Sound ID. Fluxer's default sounds have small numbers such as 1 */
    readonly id: string
    /** Sound name */
    readonly name: string
    /** Playback volume from 0 through 1 */
    readonly volume: number
    /** Custom emoji ID shown with the sound, or null without one */
    readonly emojiId: string | null
    /** Unicode emoji shown with the sound, or null without one */
    readonly emojiName: string | null
    /** Whether the sound can be played now. A community above its sound limit keeps only its oldest sounds available */
    readonly available: boolean
}

/** A soundboard sound that belongs to a community
 *
 * @category Soundboard
 */
export interface GuildSoundboardSound extends SoundboardSound {
    /** Owning guild ID */
    readonly guildId: string
    /** User ID of the account that added the sound. REST reads include it only when the bot has Create Expressions or
     * Manage Expressions. Creations, edits and gateway events always include it
     */
    readonly creatorId?: string
}

/** Add an MP3 or OGG file as a community soundboard sound.
 * Supply encoded audio bytes, because the SDK does not read a file or fetch an address
 * @example
 * ```ts
 * import { readFile } from "node:fs/promises"
 * import type { Client } from "@neontechspace/fluxerly"
 * export async function addSound(client: Client, guildId: string) {
 *     const sound = await readFile("air-horn.mp3", "base64")
 *     return client.soundboard.create(guildId, { name: "Air horn", sound, emojiName: "📯" })
 * }
 * ```
 *
 * @category Soundboard
 */
export interface SoundboardSoundCreate {
    /** 2–32 UTF-16 code units after U+000C and U+202E removal and surrounding-whitespace trimming.
     * The original string is sent unchanged
     */
    readonly name: string
    /** Base64 audio data or a data URI of an MP3 or OGG file, at most 512 KiB decoded. Fluxer reads the format from the
     * bytes and refuses a clip longer than 5.2 seconds. No file is read implicitly
     */
    readonly sound: string
    /** Playback volume from 0 through 1. Omitted or null means 1 */
    readonly volume?: number | null
    /** Custom emoji ID to show with the sound. Fluxer then ignores emojiName */
    readonly emojiId?: string | null
    /** One Unicode emoji to show with the sound, at most 64 UTF-16 code units */
    readonly emojiName?: string | null
}

/** Change a community sound's name, volume or emoji without replacing its audio. Set at least one field.
 * Fluxer replaces the whole emoji when either emoji field is set, so set both to null to remove it
 *
 * @category Soundboard
 */
export interface SoundboardSoundEdit {
    /** Replacement name, 2–32 UTF-16 code units after U+000C and U+202E removal and surrounding-whitespace trimming */
    readonly name?: string
    /** Replacement volume from 0 through 1. Null sets it to 1 */
    readonly volume?: number | null
    /** Replacement custom emoji ID, or null */
    readonly emojiId?: string | null
    /** Replacement Unicode emoji, or null. Fluxer ignores it when emojiId names an emoji */
    readonly emojiName?: string | null
}

/** Which sound soundboard.play plays. A fetched SoundboardSound or GuildSoundboardSound fits
 *
 * @category Soundboard
 */
export interface SoundboardPlayTarget {
    /** Sound ID */
    readonly id: string
    /** Owning guild ID. Fluxer finds the sound without it, and answers UNKNOWN_SOUNDBOARD_SOUND when it names another community. Null counts as omitted */
    readonly guildId?: string | null
}
