/**
 * Soundboard sound operations and gateway soundboard events.
 * Every route answers 404 NOT_FOUND while the instance has its soundboard off
 * (fluxer_api/src/api/voice/soundboard/SoundboardSwitch.ts:13-16 at 6aa78b49).
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type { AuditedRequestOptions } from "#sdk/client"
import type { ExpressionSourceGuild } from "#sdk/expressions"
import type {
    GuildSoundboardSoundDelete,
    GuildSoundboardSoundsUpdate,
    VoiceChannelEffect,
    VoiceChannelEffectEmoji,
} from "#sdk/events"
import type { GuildSoundboardSound, SoundboardSound } from "#sdk/soundboard"
import { InputValidationFailure, inputValidationFailure, unsupportedKeyFailure } from "#sdk/input-validation"
import { base64ImagePayload, identifier, inputId, nonNegativeInteger, record } from "./decode/primitives.js"
import { rejectCheck } from "./decode/trace.js"
import { decodeExpressionSource } from "./expressions.js"
import { normalizedText as text } from "./field-text.js"
import type { GuildRequest } from "./guilds.js"
import { auditSettings } from "./moderation.js"

// fluxer_common/js/fluxer-constants/src/SoundboardConstants.ts:3-8 and base64LengthForBytes in
// fluxer_common/js/fluxer-schema/src/primitives/FileValidators.ts, which rounds up to whole groups of four characters
const maximumSoundBytes = 512 * 1024
const maximumSoundCharacters = Math.ceil(maximumSoundBytes / 3) * 4
const maximumEmojiLength = 64

const volume = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 1

/** The fields every sound has, or undefined when one is missing or malformed */
function decodeSoundFields(value: unknown): SoundboardSound | undefined {
    if (
        !record(value) ||
        !identifier(value.sound_id) ||
        typeof value.name !== "string" ||
        !volume(value.volume) ||
        (value.emoji_id !== null && !identifier(value.emoji_id)) ||
        (value.emoji_name !== null && typeof value.emoji_name !== "string") ||
        typeof value.available !== "boolean"
    )
        return undefined
    return {
        id: value.sound_id,
        name: value.name,
        volume: value.volume,
        emojiId: value.emoji_id,
        emojiName: value.emoji_name,
        available: value.available,
    }
}

/** Decode a community's sound, or undefined when it is malformed or belongs to another community.
 * REST answers carry the creator as a partial user and gateway events carry only user_id
 */
export function decodeGuildSound(value: unknown, guildId?: string): GuildSoundboardSound | undefined {
    const sound = decodeSoundFields(value)
    if (!sound || !record(value) || !identifier(value.guild_id)) return undefined
    if (guildId !== undefined && value.guild_id !== guildId) return undefined
    if (value.user_id !== undefined && !identifier(value.user_id)) return undefined
    if (value.user !== undefined && !(record(value.user) && identifier(value.user.id))) return undefined
    const creatorId = record(value.user) ? (value.user.id as string) : value.user_id
    return Object.freeze({ ...sound, guildId: value.guild_id, ...(creatorId === undefined ? {} : { creatorId }) })
}

/** Decode a complete sound list, or undefined when any sound is malformed or repeated */
function sounds<A extends SoundboardSound>(value: unknown, decode: (item: unknown) => A | undefined) {
    if (!Array.isArray(value)) return undefined
    const result: A[] = []
    const ids = new Set<string>()
    for (const item of value) {
        const sound = decode(item)
        if (!sound || ids.has(sound.id)) return undefined
        ids.add(sound.id)
        result.push(sound)
    }
    return Object.freeze(result)
}

/** Decode a community's complete sound collection, or undefined when any sound is malformed or repeated */
export const guildSounds = (value: unknown, guildId: string) => sounds(value, (item) => decodeGuildSound(item, guildId))

export function decodeGuildSoundDelete(value: unknown): GuildSoundboardSoundDelete | undefined {
    if (!record(value) || !identifier(value.guild_id) || !identifier(value.sound_id)) return undefined
    return Object.freeze({ guildId: value.guild_id, id: value.sound_id })
}

export function decodeGuildSoundsUpdate(value: unknown): GuildSoundboardSoundsUpdate | undefined {
    if (!record(value) || !identifier(value.guild_id)) return undefined
    const changed = guildSounds(value.soundboard_sounds, value.guild_id)
    return changed && Object.freeze({ guildId: value.guild_id, changed })
}

function decodeEffectEmoji(value: unknown): VoiceChannelEffectEmoji | null | undefined {
    if (value === null) return null
    if (
        !record(value) ||
        (value.id !== null && !identifier(value.id)) ||
        typeof value.name !== "string" ||
        typeof value.animated !== "boolean"
    )
        return undefined
    return Object.freeze({ id: value.id, name: value.name, animated: value.animated })
}

/** Decode VOICE_CHANNEL_EFFECT_SEND (fluxer_api/src/api/voice/soundboard/SoundboardSendService.ts:156-197 at 6aa78b49) */
export function decodeVoiceChannelEffect(value: unknown): VoiceChannelEffect | undefined {
    if (
        !record(value) ||
        !identifier(value.channel_id) ||
        (value.guild_id !== null && !identifier(value.guild_id)) ||
        !identifier(value.user_id) ||
        (value.animation_type !== null && !nonNegativeInteger(value.animation_type)) ||
        !nonNegativeInteger(value.animation_id) ||
        !identifier(value.sound_id) ||
        !volume(value.sound_volume)
    )
        return undefined
    const emoji = decodeEffectEmoji(value.emoji)
    if (emoji === undefined) return undefined
    return Object.freeze({
        channelId: value.channel_id,
        guildId: value.guild_id,
        userId: value.user_id,
        soundId: value.sound_id,
        volume: value.sound_volume,
        emoji,
        animationType: value.animation_type,
        animationId: value.animation_id,
    })
}

const idExplanation = (subject: string) =>
    `${subject} IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly`

function soundTarget(target: unknown): { readonly guildId: string; readonly id: string } | InputValidationFailure {
    if (!record(target)) return inputValidationFailure("target", "type", "Sound targets must be objects")
    const guildId = inputId(target.guildId)
    if (guildId === undefined) return inputValidationFailure("target.guildId", "format", idExplanation("Guild"))
    const id = inputId(target.id)
    if (id === undefined) return inputValidationFailure("target.id", "format", idExplanation("Sound"))
    return { guildId, id }
}

/** The JSON body of a creation or an edit, whose rules differ only in the sound file and the required name
 * (fluxer_common/js/fluxer-schema/src/domains/guild/GuildSoundboardSchemas.ts:23-59 at 6aa78b49)
 */
function soundBody(input: unknown, create: boolean): string | InputValidationFailure {
    if (!record(input)) return inputValidationFailure("input", "type", "Sound input must be an object")
    const unsupported = unsupportedKeyFailure(
        input,
        ["name", ...(create ? ["sound"] : []), "volume", "emojiId", "emojiName"],
        "input",
        "the sound input",
    )
    if (unsupported) return unsupported
    const { name, sound, volume: level, emojiId, emojiName } = input
    if ((create || name !== undefined) && !text(name, 2, 32))
        return inputValidationFailure(
            "name",
            "length",
            "Sound name must contain 2 through 32 UTF-16 code units after Fluxer's normalization",
        )
    if (create) {
        const checked = base64ImagePayload(sound)
        if (!("payload" in checked))
            return inputValidationFailure(
                "sound",
                "format",
                checked.problem === "padding"
                    ? "Sound is not canonical base64: The bits before its = padding must be zero, as Fluxer requires. Encode the bytes with Buffer's base64 encoding"
                    : "Sound must be the base64 data of an MP3 or OGG file, alone or as a data URI",
            )
        if (checked.payload.length > maximumSoundCharacters)
            return inputValidationFailure("sound", "size", "Sound files must not exceed 512 KiB")
    }
    if (level !== undefined && level !== null && !volume(level))
        return inputValidationFailure("volume", "range", "Sound volume must be null or a number from 0 through 1")
    // Fluxer reads an empty string in a nullable field as null (fluxer_api/src/api/Validator.ts:59-63 at 6aa78b49)
    const emoji = emojiId === undefined ? undefined : emojiId === null || emojiId === "" ? null : inputId(emojiId)
    if (emojiId !== undefined && emoji === undefined)
        return inputValidationFailure("emojiId", "format", idExplanation("Emoji"))
    // Fluxer also checks that it is one emoji, with the emoji list of its own release
    if (
        emojiName !== undefined &&
        emojiName !== null &&
        !(typeof emojiName === "string" && emojiName.length <= maximumEmojiLength)
    )
        return inputValidationFailure(
            "emojiName",
            "length",
            "Sound emoji must be null or one Unicode emoji of at most 64 UTF-16 code units",
        )
    const json = JSON.stringify({
        name,
        sound,
        volume: level,
        emoji_id: emoji,
        emoji_name: emojiName === "" ? null : emojiName,
    })
    return json === "{}" ? inputValidationFailure("input", "required", "Sound edit must contain a change") : json
}

export function soundDefaults(): GuildRequest<readonly SoundboardSound[]> {
    return {
        guildId: "0",
        bucket: "soundboard:default:list",
        path: "/soundboard-default-sounds",
        method: "GET",
        status: 200,
        decode: (value) =>
            sounds(value, (item) => {
                const sound = decodeSoundFields(item)
                return sound && Object.freeze(sound)
            }),
    }
}

export function soundList(rawGuildId: string): GuildRequest<readonly GuildSoundboardSound[]> | InputValidationFailure {
    const guildId = inputId(rawGuildId)
    if (guildId === undefined) return inputValidationFailure("guildId", "format", idExplanation("Guild"))
    return {
        guildId,
        bucket: "guild:soundboard:list",
        path: `/guilds/${guildId}/soundboard-sounds`,
        method: "GET",
        status: 200,
        decode: (value) => (record(value) ? guildSounds(value.items, guildId) : undefined),
    }
}

/** One sound's request, whose answer must be the targeted sound */
function soundRequest(
    { guildId, id }: { readonly guildId: string; readonly id: string },
    bucket: string,
): GuildRequest<GuildSoundboardSound> {
    return {
        guildId,
        bucket,
        path: `/guilds/${guildId}/soundboard-sounds/${id}`,
        method: "GET",
        status: 200,
        decode: (value) => {
            const sound = decodeGuildSound(value, guildId)
            return sound === undefined || sound.id === id ? sound : rejectCheck("targetMismatch")
        },
    }
}

export function soundFetch(target: unknown): GuildRequest<GuildSoundboardSound> | InputValidationFailure {
    const ids = soundTarget(target)
    // List and single reads share one Fluxer bucket (rate_limit_configs/GuildRateLimitConfig.ts:191-194 at 6aa78b49)
    return ids instanceof InputValidationFailure ? ids : soundRequest(ids, "guild:soundboard:list")
}

export function soundCreate(
    rawGuildId: string,
    input: unknown,
    options?: AuditedRequestOptions,
): GuildRequest<GuildSoundboardSound> | InputValidationFailure {
    const guildId = inputId(rawGuildId)
    if (guildId === undefined) return inputValidationFailure("guildId", "format", idExplanation("Guild"))
    const json = soundBody(input, true)
    if (json instanceof InputValidationFailure) return json
    const audit = auditSettings(options)
    if (audit instanceof InputValidationFailure) return audit
    return {
        ...audit,
        guildId,
        bucket: "guild:soundboard:create",
        path: `/guilds/${guildId}/soundboard-sounds`,
        method: "POST",
        status: 200,
        json,
        decode: (value) => decodeGuildSound(value, guildId),
    }
}

export function soundEdit(
    target: unknown,
    input: unknown,
    options?: AuditedRequestOptions,
): GuildRequest<GuildSoundboardSound> | InputValidationFailure {
    const ids = soundTarget(target)
    if (ids instanceof InputValidationFailure) return ids
    const json = soundBody(input, false)
    if (json instanceof InputValidationFailure) return json
    const audit = auditSettings(options)
    if (audit instanceof InputValidationFailure) return audit
    const base = soundRequest(ids, "guild:soundboard:update")
    return { ...base, ...audit, method: "PATCH", json }
}

export function soundDelete(
    target: unknown,
    options?: AuditedRequestOptions,
): GuildRequest<void> | InputValidationFailure {
    const ids = soundTarget(target)
    if (ids instanceof InputValidationFailure) return ids
    const audit = auditSettings(options)
    if (audit instanceof InputValidationFailure) return audit
    return {
        ...audit,
        guildId: ids.guildId,
        bucket: "guild:soundboard:delete",
        path: `/guilds/${ids.guildId}/soundboard-sounds/${ids.id}`,
        method: "DELETE",
        status: 204,
        decode: () => undefined,
    }
}

/** Fluxer's API document lists only user tokens for this route, while its controller accepts bot tokens too
 * (fluxer_api/src/api/guild/controllers/GuildSoundboardController.ts at 6aa78b49)
 */
export function soundSource(target: unknown): GuildRequest<ExpressionSourceGuild> | InputValidationFailure {
    const ids = soundTarget(target)
    if (ids instanceof InputValidationFailure) return ids
    return {
        guildId: ids.guildId,
        bucket: "guild:soundboard:source",
        path: `/soundboard-sounds/${ids.id}/guild/${ids.guildId}`,
        method: "GET",
        status: 200,
        decode: (value) => {
            const source = decodeExpressionSource(value)
            return source === undefined || source.id === ids.guildId ? source : rejectCheck("targetMismatch")
        },
    }
}

export function soundPlay(rawChannelId: string, sound: unknown): GuildRequest<void> | InputValidationFailure {
    const channelId = inputId(rawChannelId)
    if (channelId === undefined) return inputValidationFailure("channelId", "format", idExplanation("Channel"))
    if (!record(sound)) return inputValidationFailure("sound", "type", "The sound to play must be an object")
    const id = inputId(sound.id)
    if (id === undefined) return inputValidationFailure("sound.id", "format", idExplanation("Sound"))
    // Fluxer reads null and an empty string as an omitted community
    const omitted = sound.guildId === undefined || sound.guildId === null || sound.guildId === ""
    const guildId = omitted ? undefined : inputId(sound.guildId)
    if (!omitted && guildId === undefined)
        return inputValidationFailure("sound.guildId", "format", idExplanation("Guild"))
    return {
        guildId: channelId,
        bucket: "voice:soundboard:send",
        path: `/channels/${channelId}/send-soundboard-sound`,
        method: "POST",
        status: 204,
        json: JSON.stringify({ sound_id: id, source_guild_id: guildId }),
        decode: () => undefined,
    }
}
