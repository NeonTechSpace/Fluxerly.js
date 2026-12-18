import { type InputValidationFailure, inputValidationFailure } from "#sdk/input-validation"
import { inputId, snapshotArray } from "./decode/primitives.js"

// Fluxer's MAX_GROUP_DM_OTHER_RECIPIENTS excludes the creator. An instance can set a lower limit
const maxGroupRecipients = 99

/** Validate the same recipient list for the client and the offline transports, without importing the client runtime */
export function groupRecipientIds(rawRecipientIds: unknown): readonly string[] | InputValidationFailure {
    if (!Array.isArray(rawRecipientIds))
        return inputValidationFailure("recipientIds", "type", "Group DM recipient IDs must be an array")
    const items = snapshotArray(rawRecipientIds, maxGroupRecipients)
    if (items === undefined)
        return inputValidationFailure(
            "recipientIds",
            "length",
            `Group DM creation accepts at most ${maxGroupRecipients} recipient IDs`,
        )
    const trimmed = items.map(inputId)
    if (!trimmed.every((id) => id !== undefined))
        return inputValidationFailure(
            "recipientIds[]",
            "format",
            "Recipient IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    if (new Set(trimmed).size !== trimmed.length)
        return inputValidationFailure("recipientIds", "unique", "Recipient IDs must be unique")
    return trimmed
}
