import { EmbedLimits } from "#sdk/embeds"
import { InputValidationFailure, inputValidationFailure } from "#sdk/input-validation"
import { nonNegativeInteger, record } from "./decode/primitives.js"

// Fluxer's messages.mdx lists an integer. RichEmbedRequest also accepts decimal strings through
// coerceNumberFromString(ColorType) in fluxer_common/js/fluxer-schema/src/domains/message/MessageRequestSchemas.ts:111
// and primitives/SchemaPrimitives.ts:26,120-125,145-158. Six digits here are decimal, while colors.parse reads hex
export function parseEmbedColor(value: unknown): number | undefined {
    if (typeof value === "string") {
        const trimmed = value.trim()
        if (!/^[+-]?\d+$/.test(trimmed)) return undefined
        value = Number(trimmed)
    }
    return nonNegativeInteger(value, EmbedLimits.colorMax) ? value : undefined
}

export const embedColorExplanation =
    "Embed color must be an integer from 0 through 16,777,215 or a decimal string in that range"

// Only these projected sections contain nested text. Keep arrays (even empty ones) and numeric zero.
// Never recurse through arbitrary caller values. Edge handles circular input at JSON serialization
function absent([key, value]: [string, unknown]): boolean {
    if (key === "author" || key === "footer" || key === "image" || key === "thumbnail")
        return record(value) && Object.values(value).every((field) => field === "")
    return value === ""
}

/** Where empty strings count as absent, Fluxer turns an embed whose values are all absent into null and then refuses
 * it (fluxer_api/src/api/Validator.ts:68-78 and fluxer_common/js/fluxer-schema/src/domains/webhook/WebhookRequestSchemas.ts:170), so such an embed fails locally
 */
export const keptEmbed = (embed: Record<string, unknown> | InputValidationFailure) =>
    embed instanceof InputValidationFailure || !Object.entries(embed).every(absent)
        ? embed
        : inputValidationFailure(
              "embeds[]",
              "required",
              "Each embed in a webhook message edit needs a nonempty value, as Fluxer treats empty text there as absent and refuses an embed with none",
          )
