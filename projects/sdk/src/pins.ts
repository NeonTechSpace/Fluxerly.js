import type { Message, MessageCore } from "./messages.js"

/** Choose one page of pins for messages.fetchPins.
 * Pages are ordered by when messages were pinned, not when they were created. Use iteratePins for bounded multi-page traversal.
 * Fields are captured once. Invalid timestamps, limits and unknown properties are rejected before the request
 *
 * @category Messages
 */
export interface MessagePinsQuery {
    /** Maximum pins requested in this page, an integer from 1 through 50, default 50 */
    readonly limit?: number
    /** Pin-time cursor that selects older pin times, such as the ISO 8601 timestamp "2026-01-01T00:00:00Z". Omit to start
     * with the newest visible pins. Any text that `Date.parse` reads is accepted and sent unchanged, and other text is
     * rejected before dispatch. Include a timezone, because Fluxer reads a time without one in the server's own timezone.
     * Page ordering and cursor progress retain every fractional digit and compare timestamps by instant across offsets
     */
    readonly before?: string
}

/** One pin observed by a request, pairing a message snapshot with the time it was pinned.
 * Later unpins, repins and message edits do not update this frozen object
 *
 * @category Messages
 */
export interface MessagePin<M extends MessageCore = Message> {
    /** Message as returned by this page, using the client's messageFields selection */
    readonly message: M
    /** Time Fluxer pinned the message, preserved as an ISO 8601 string with a timezone */
    readonly pinnedAt: string
}

/** One frozen page of pins, ordered newest pin time first.
 * Pins added or removed during traversal, or pins with the same timestamp, can cause a multi-page list to miss messages.
 * A message can recur on later timestamp pages, even though IDs are unique within one page
 *
 * @category Messages
 */
export interface MessagePinsPage<M extends MessageCore = Message> {
    /** Pins in Fluxer's received order, with no more entries than the requested limit */
    readonly items: readonly MessagePin<M>[]
    /** True when Fluxer reports more visible pins after this page */
    readonly hasMore: boolean
    /** Timestamp to pass as before, using the last pin time when hasMore is true, otherwise null.
     * In a manual loop, deduplicate message IDs and stop if this cursor fails to move to an older time
     */
    readonly nextBefore: string | null
}

/** Notice that a channel's pins changed, without identifying the pinned or unpinned message.
 * Fetch pins explicitly for the current list. This event does not fetch it automatically
 *
 * @category Events and collectors
 */
export interface ChannelPinsUpdate {
    /** Affected channel ID as a decimal string */
    readonly channelId: string
    /** Community ID when Fluxer supplies it. Omission means no community context was supplied, not a confirmed private channel.
     * No channel lookup or cache inference supplies this field
     */
    readonly guildId?: string
    /** Last-pin time supplied by Fluxer as an ISO 8601 string, or null.
     * This value can stay unchanged after an unpin, so it is not a unique change cursor
     */
    readonly lastPinTimestamp: string | null
}
