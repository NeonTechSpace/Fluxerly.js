/**
 * The SDK's ISO-8601 timestamp grammar for provider data and timestamp inputs.
 * Invariant: A timestamp has a calendar date, a T separator, hours, minutes and seconds, an optional fraction of any
 * length and a Z or ±hh:mm offset, names a real calendar day, and is kept exactly as received or supplied. Inputs that
 * Fluxer reads more loosely, embed times and thread cursors, may also write the offset as ±hhmm or leave it out.
 * Implements [SDK contracts: Validation requirements](/docs/SDK-CONTRACTS.md#validation-requirements)
 */

const monthDays = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const
const isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

/** Reject calendar overflow that Date.parse normalizes, such as April 31, and values Date.parse cannot read */
export function validCalendarTimestamp(value: string): boolean {
    const match = /^(\d{4})-(\d{2})-(\d{2})T/.exec(value)
    if (match === null) return false
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    if (month < 1 || month > 12 || day < 1) return false
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
    const maximum = month === 2 && leap ? 29 : monthDays[month - 1]!
    return day <= maximum && Number.isFinite(Date.parse(value))
}

/** An ISO-8601 timestamp with seconds, any fraction and a Z or ±hh:mm offset, on a real calendar day */
export const timestamp = (value: unknown): value is string =>
    typeof value === "string" && isoTimestamp.test(value) && validCalendarTimestamp(value)

const looseIsoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/

/** A caller timestamp in the forms of Fluxer's IsoTimestampStringType, whose offset may be ±hhmm or absent
 * (fluxer_common/js/fluxer-schema/src/primitives/DateValidators.ts:4-14 at dceea4e2)
 */
export const looseTimestamp = (value: unknown): value is string =>
    typeof value === "string" && looseIsoTimestamp.test(value) && validCalendarTimestamp(value)

/** Whether a caller cursor names an exact instant. Fluxer reads one without an offset in the server's own timezone, which
 * the SDK cannot know, so such a cursor is never compared with the times of a page
 */
export const namesInstant = (cursor: string): boolean =>
    looseTimestamp(cursor) && /(?:Z|[+-]\d{2}:?\d{2})$/.test(cursor)

/** An embed time as Fluxer's DateTimeType reads it: A loose timestamp or whole Unix epoch milliseconds from 1970 on
 * (fluxer_common/js/fluxer-schema/src/primitives/QueryValidators.ts:36-44 at dceea4e2)
 */
export const embedTimestamp = (value: unknown): value is string | number =>
    typeof value === "number"
        ? Number.isInteger(value) && value >= 0 && value <= 8_640_000_000_000_000
        : looseTimestamp(value)

/** What an embed time must be, shared by every message route */
export const embedTimestampExplanation =
    "Embed timestamp must be an ISO 8601 timestamp such as 2026-01-01T00:00:00Z or nonnegative whole Unix epoch milliseconds"

/** A timestamp or null */
export const nullableTimestamp = (value: unknown): value is string | null => value === null || timestamp(value)
