import type { GuildThreadChannel } from "./channels.js"
import type { Message, MessageCore } from "./messages.js"
import type { PaginationQuery } from "./pagination.js"

/** Community or channel in which to search messages visible to the bot.
 * Supply at least guildId or channelId, as decimal strings, or both.
 * Search uses the bot's current access permissions, not another account's permissions or access the bot had earlier.
 * When both IDs are supplied, guildId selects the community and channelId does not narrow the search. Supply only channelId
 * for a channel search, or use query.channelIds to restrict a community search.
 * The SDK captures the supplied IDs once when the request or traversal starts
 *
 * @category Messages
 */
export type MessageSearchContext =
    | {
          /** Community ID defining the search context, as a decimal string */
          readonly guildId: string
          /** Optional channel context supplied alongside the community ID, as a decimal string */
          readonly channelId?: string
      }
    | {
          /** Optional community ID supplied with this channel context, as a decimal string */
          readonly guildId?: string
          /** Channel ID defining the search context, as a decimal string */
          readonly channelId: string
      }

/**
 * Author category used by Fluxer's message search: A user, bot or webhook sender
 *
 * @category Messages
 */
export type MessageSearchAuthorType = "user" | "bot" | "webhook"

/** Kind of content to require or exclude in Fluxer's message search.
 * The kind snapshot identifies copied content in a forwarded message.
 * The image, sound, video and file categories inspect uploaded attachments, including attachments copied in forwards. The
 * file category includes every attachment type. The embed category matches generated previews or supplied embeds. The link
 * category matches URLs in message text, including copied text in forwards. Fluxer accepts the poll category but its index
 * never marks a message as having a poll, so it matches nothing
 *
 * @category Messages
 */
export type MessageSearchContentType =
    "image" | "sound" | "video" | "file" | "sticker" | "embed" | "link" | "poll" | "snapshot"

/**
 * Embed category to require or exclude in Fluxer's message search.
 * These categories inspect generated or supplied embeds, not uploaded attachments
 *
 * @category Messages
 */
export type MessageSearchEmbedType = "image" | "video" | "sound" | "article"

/** Filters and paging settings for one messages.search request.
 * Fluxer searches an index that may not yet include recent edits or deletions.
 * Search does not read message history or the local cache. Results are not added to the message cache.
 * Omit a filter to leave that criterion unspecified. Fluxer combines and interprets the supplied search criteria.
 * Unknown properties, invalid values and lists exceeding the documented limits are rejected locally.
 * The SDK copies each filter array when the operation starts, so later changes to the array do not affect this request.
 * All ID filters use decimal strings. Text limits count UTF-16 code units, the units used by JavaScript string.length.
 * Fluxer measures every search text after removing form feeds and U+202E and trimming surrounding whitespace, so the
 * SDK checks the same view and a blank text fails locally with reason input. The text is sent as given
 *
 * @category Messages
 */
export interface MessageSearchQuery {
    /** Maximum indexed messages requested, an integer from 1 through 25, default 25 */
    readonly limit?: number
    /** Numbered result page, an integer from 1 through 400 with 1 meaning the first page. Defaults to 1 when cursor is
     * omitted. Cannot be combined with cursor
     */
    readonly page?: number
    /** Opaque search cursor returned by a previous MessageSearchResultsPage for paging past page 400 on Elasticsearch.
     * Must contain 1 through 16 strings and cannot be combined with page. Fluxer's search documentation marks cursor as
     * unused for paging, whereas Fluxer's Elasticsearch search backend accepts cursor (search_after) past page 400 and
     * single-channel search or Meilisearch omits it
     */
    readonly cursor?: readonly string[]
    /** Include message IDs smaller than this decimal ID */
    readonly maxId?: string
    /** Include message IDs greater than this decimal ID */
    readonly minId?: string
    /** Text for Fluxer to search, from 1 through 1,024 UTF-16 code units after trimming. Blank text fails locally */
    readonly content?: string
    /** Multiple search texts, at most 100 strings, each from 1 through 1,024 UTF-16 code units */
    readonly contents?: readonly string[]
    /** Contiguous phrases to match, at most 10 strings, each from 1 through 1,024 UTF-16 code units */
    readonly exactPhrases?: readonly string[]
    /** Limit matches to these channel IDs, at most 500 decimal strings */
    readonly channelIds?: readonly string[]
    /** Exclude matches from these channels, at most 500 decimal ID strings */
    readonly excludeChannelIds?: readonly string[]
    /** Author categories to include, at most 20 entries */
    readonly authorTypes?: readonly MessageSearchAuthorType[]
    /** Author categories to exclude, at most 20 entries */
    readonly excludeAuthorTypes?: readonly MessageSearchAuthorType[]
    /** Match messages from these author IDs, at most 100 decimal strings */
    readonly authorIds?: readonly string[]
    /** Exclude messages from these author IDs, at most 100 decimal strings */
    readonly excludeAuthorIds?: readonly string[]
    /** Match account mentions using these IDs, at most 100 decimal strings */
    readonly mentions?: readonly string[]
    /** Exclude matches mentioning these accounts, at most 100 decimal ID strings */
    readonly excludeMentions?: readonly string[]
    /** Require or exclude messages that Fluxer's index marks as mentioning @everyone or @here */
    readonly mentionedEveryone?: boolean
    /** Require pinned messages with true, or unpinned messages with false, according to the index */
    readonly pinned?: boolean
    /** Content categories to require, at most 20 entries */
    readonly has?: readonly MessageSearchContentType[]
    /** Content categories to exclude, at most 20 entries */
    readonly excludeHas?: readonly MessageSearchContentType[]
    /** Embed categories to require, at most 20 entries, including generated and explicitly supplied embeds */
    readonly embedTypes?: readonly MessageSearchEmbedType[]
    /** Embed categories to exclude, at most 20 entries, including generated and explicitly supplied embeds */
    readonly excludeEmbedTypes?: readonly MessageSearchEmbedType[]
    /** Embed provider names to match, at most 50 strings of 1 through 256 UTF-16 code units each */
    readonly embedProviders?: readonly string[]
    /** Embed provider names to exclude, at most 50 strings of 1 through 256 UTF-16 code units each */
    readonly excludeEmbedProviders?: readonly string[]
    /** Link hostnames to match, at most 100 strings of 1 through 255 UTF-16 code units each */
    readonly linkHostnames?: readonly string[]
    /** Link hostnames to exclude, at most 100 strings of 1 through 255 UTF-16 code units each */
    readonly excludeLinkHostnames?: readonly string[]
    /** Attached file names to match, at most 100 strings of 1 through 1,024 UTF-16 code units each */
    readonly attachmentFilenames?: readonly string[]
    /** Attached file names to exclude, at most 100 strings of 1 through 1,024 UTF-16 code units each */
    readonly excludeAttachmentFilenames?: readonly string[]
    /** Attached file extensions to match, at most 50 strings of 1 through 32 UTF-16 code units each. Use lowercase and leave out the dot, such as png. Fluxer's search index omits extensions longer than 10 characters, so use attachmentFilenames for those files */
    readonly attachmentExtensions?: readonly string[]
    /** Attached file extensions to exclude, at most 50 strings of 1 through 32 UTF-16 code units each. Use lowercase and leave out the dot, such as png. Fluxer's search index omits extensions longer than 10 characters, so use attachmentFilenames for those files */
    readonly excludeAttachmentExtensions?: readonly string[]
    /** Request timestamp or relevance order, default timestamp. On Fluxer's default Elasticsearch search engine, relevance currently returns the newest message IDs first instead of ranking matches */
    readonly sortBy?: "timestamp" | "relevance"
    /** Ascending or descending timestamp order, default desc. Fluxer ignores this setting when sortBy is relevance */
    readonly sortOrder?: "asc" | "desc"
    /** Request results from channels Fluxer marks NSFW, default false. In an age-restricted community, guild search includes NSFW results for eligible callers, including bots, even when omitted or false. Channel access checks still apply */
    readonly includeNsfw?: boolean
}

/** Channel information supplied beside message search results.
 * This frozen snapshot is not a complete channel, cached channel or permission check. It keeps only id, guild_id,
 * name and type of the channel Fluxer sends. Use channels.fetch for the whole channel, or a raw client.rest.request
 * POST to /search/messages for Fluxer's complete search body
 *
 * @category Messages
 */
export interface MessageSearchChannel {
    /** Channel ID as a decimal string */
    readonly id: string
    /** Owning community ID, when Fluxer supplied it */
    readonly guildId?: string
    /** Observed channel name, when supplied. An unnamed group DM has null, and other private channels may omit it */
    readonly name?: string | null
    /** Fluxer's numeric channel type, including unrecognized future values */
    readonly type: number
}

/** Successful search response indicating that Fluxer is still preparing an index.
 * No messages or result total are available yet. Retry later with another explicit search request.
 * The SDK does not poll or retry indexing automatically
 *
 * @category Messages
 */
export interface MessageSearchIndexingPage {
    /** True distinguishes this response from a MessageSearchResultsPage */
    readonly indexing: true
}

/** Search results returned once Fluxer's index can answer the request.
 * The page and its nested results are frozen. Later index updates can change later pages and totals.
 * Check indexing before reading results, since search can instead return MessageSearchIndexingPage.
 * When Fluxer supplies cursor (as its Elasticsearch backend does for paging past page 400), the frozen cursor array is
 * preserved on the page
 *
 * @category Messages
 */
export interface MessageSearchResultsPage<M extends MessageCore = Message> {
    /** False distinguishes this response from an index-preparation response */
    readonly indexing: false
    /** Indexed message snapshots using the client's messageFields selection, without extra fetches or cache writes */
    readonly messages: readonly M[]
    /** One channel snapshot per distinct channel in messages that is not a thread, without extras, private recipient lists or permission data */
    readonly channels: readonly MessageSearchChannel[]
    /** One thread snapshot per distinct thread in messages, with membership set on each thread the bot has joined.
     * Each message's channelId names exactly one entry of channels or threads. These snapshots never enter the channel cache
     */
    readonly threads: readonly GuildThreadChannel[]
    /** Indexed match count observed with this response, not a stable count for a multi-page run */
    readonly total: number
    /** Page capacity Fluxer reported for this response, not necessarily the number of returned messages */
    readonly hitsPerPage: number
    /** Page number Fluxer applied, starting at 1. Fluxer echoes 1 when paged by cursor */
    readonly page: number
    /** Opaque sort cursor for continuing past page 400 on Elasticsearch, omitted when the backend returns none */
    readonly cursor?: readonly string[]
}

/** Successful outcome of one messages.search request.
 * Branch on indexing before accessing result fields
 *
 * @category Messages
 */
export type MessageSearchPage<M extends MessageCore = Message> = MessageSearchIndexingPage | MessageSearchResultsPage<M>

/** Limit how many messages and pages messages.iterateSearch can read.
 * Each consumption starts at page 1 for the given context and filters, then reads numbered pages through page 400 and
 * continues past page 400 with the returned cursor when the search backend supplies one.
 * Limits are captured once when that consumption starts.
 * If more results remain past page 400 and the backend returned no cursor (such as single-channel search or
 * Meilisearch), traversal fails with PaginationError reason pageLimit. If a cursor page returns no messages or repeats
 * the same cursor, traversal fails with PaginationError reason cursorStalled.
 * No background prefetch runs. An indexing response fails traversal with PaginationError reason indexing rather than polling
 *
 * @category Messages
 */
export interface MessageSearchIterationLimits extends PaginationQuery {
    /** Maximum messages per request, an integer from 1 through 25, default 25.
     * Request capacity is the smaller of this value and maxItems, fixed throughout the scan to preserve page offsets
     */
    readonly pageSize?: number
}
