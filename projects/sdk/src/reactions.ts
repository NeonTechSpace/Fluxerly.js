import type { RequestOptions } from "./client.js"
import type { MessageReference } from "./messages.js"
import type { ExpressionBase } from "./expressions.js"
import type { GuildMember } from "./guilds.js"
import { HelperError } from "./helpers.js"
import { inputId, record } from "./internal/decode/primitives.js"
import { normalizeText } from "./internal/text-normalize.js"

/** Options for adding or removing a reaction, including an optional gateway session correlation ID
 *
 * @category Options
 */
export interface ReactionRequestOptions extends RequestOptions {
    /**
     * Optional gateway session identifier (1–64 characters) of the request. In a community, Fluxer does not deliver the
     * reaction event to this session when it belongs to the account whose reaction changed, and no event carries the ID.
     * In a direct message or group, every event carries it
     */
    readonly sessionId?: string
}

/** Choose one page of users who reacted with a particular emoji.
 * Pass to messages.fetchReactionUsers. Use iterateReactionUsers to traverse bounded multiple pages.
 * Fields are captured once. Unknown properties and invalid limits or IDs are rejected before the request
 *
 * @category Messages
 */
export interface ReactionUsersQuery {
    /** Maximum users requested in this page, an integer from 1 through 100, default 25 */
    readonly limit?: number
    /** Return user IDs greater than this decimal ID, excluding the cursor user. Omit to start at the first page */
    readonly after?: string
}

/** Account identity returned in a reaction-user page.
 * This frozen snapshot has no account methods, community membership details or automatically refreshed data.
 * Optional fields are absent when Fluxer omits them
 *
 * @category Messages
 */
export interface ReactionUser {
    /** Account ID as a decimal string, not a JavaScript number */
    readonly id: string
    /** Username at the time Fluxer returned this page */
    readonly username: string
    /** True if Fluxer marked the account as a bot, otherwise false. Fluxer names it bot */
    readonly isBot: boolean
    /** Discriminator that tells accounts with the same username apart */
    readonly discriminator?: string
    /** Account-wide display name, null when unset. Fluxer names it global_name */
    readonly displayName?: string | null
    /** Avatar asset hash, not an image URL, null when the account has no avatar */
    readonly avatar?: string | null
    /** Dominant avatar color, or null */
    readonly avatarColor?: number | null
    /** Whether Fluxer marked this as an official system account. Fluxer names it system */
    readonly isSystem?: boolean
    /** Public account flags. Unrecognized 32-bit values are kept */
    readonly flags?: number
    /** Account-wide reply mention preference: 0 for none, 1 to prefer a mention, 2 to prefer no mention.
     * Values 5 and 6 have the same preferences as 1 and 2 without a warning on override.
     * Absent when Fluxer omits it or sends a value this SDK version does not know, so a new preference never fails the
     * read. This is descriptive only, and sending and replying keep using explicit AllowedMentions
     */
    readonly mentionFlags?: 0 | 1 | 2 | 5 | 6
}

/** One frozen page of users who reacted with the requested emoji.
 * Users are ordered by ascending ID. Concurrent reaction changes can affect later pages.
 * Several pages do not represent one fixed list of people who reacted
 *
 * @category Messages
 */
export interface ReactionUsersPage {
    /** Users ordered by ascending decimal ID, with no more than the requested limit */
    readonly items: readonly ReactionUser[]
    /** True when Fluxer reported more users after this page */
    readonly hasMore: boolean
    /** Cursor to pass as after for the next request. The last returned user ID when hasMore is true, otherwise null */
    readonly nextAfter: string | null
}

/** Emoji accepted by reaction operations and reaction collector selection.
 * Pass literal Unicode such as `"👍"`, custom markup such as `"<:party:123>"` or `"<a:party:123>"`,
 * a `{ name, id?, animated? }` value (including nullable `MessageReactionEmoji` values from `message.reactions`),
 * or a `GuildEmoji` returned by `client.emojis`.
 * Values returned by `format.parseCustomEmoji`, `emojis.fetchMetadata`, `message.reactions` and reaction events can be reused directly
 *
 * Custom names use 1 through 32 ASCII letters, digits, underscores or hyphens. IDs are decimal strings.
 * Markup must occupy the whole string. Shortcodes such as `:wave:` and URL-encoded text are rejected.
 * Custom animation flags are optional and do not change the request identity or collector match
 *
 * Unicode input receives Fluxer's normalization, which removes U+000C and U+202E and trims whitespace, and requests send the result as given.
 * Fluxer keeps the variation selector U+FE0F and stores `"❤️"` with it and `"❤"` without it as two separate reactions, so an operation reaches only the spelling it names.
 * Fluxer's app adds emojis such as `"❤️"` and `"✌️"` with U+FE0F. To act on an existing reaction, pass the emoji from `message.reactions` or the reaction event.
 * Collectors, `reactions.matches` and `reactions.key` ignore U+FE0F, so either spelling matches a user's reaction.
 * Unicode input is limited to 64 UTF-16 code units and rejects spaces, control characters and reserved markup characters.
 * Fluxer checks that the emoji is supported and that the bot may use it. The SDK does not fetch the emoji or decide whether the bot has permission to use it
 *
 * @category Messages
 */
export type ReactionEmojiInput =
    | string
    | ReactionEmoji
    | {
          /** Literal Unicode emoji text or custom emoji name */
          readonly name: string
          /** Custom emoji ID as a decimal string, or null or undefined for Unicode emoji */
          readonly id?: string | null | undefined
          /** Whether a custom emoji is animated, or null or undefined when unspecified */
          readonly animated?: boolean | null | undefined
      }
    | ExpressionBase

/** Emoji identity supplied in a reaction event.
 * This frozen value records the name and any custom ID or animation flag supplied by Fluxer
 *
 * @category Messages
 */
export interface ReactionEmoji {
    /** Literal Unicode emoji text, or the custom emoji name at event time */
    readonly name: string
    /** Custom emoji ID as a decimal string. Absent for Unicode emoji */
    readonly id?: string
    /** Whether a custom emoji is animated, when supplied. Absence means unknown and Unicode emoji omit this field */
    readonly animated?: boolean
}

/** Message address carried by a reaction event, with optional community context and session correlation ID.
 * The `id` field is the message ID.
 * Gateway reconnection can miss events. An event does not show current counts or everyone who reacted.
 * The acting member of an addition or removal is available as MessageReaction.member or on each entry of
 * MessageReactionBatch.reactions
 *
 * @category Messages
 */
export interface ReactionTarget extends MessageReference {
    /** Owning community ID when supplied. Absence alone does not establish private-channel scope */
    readonly guildId?: string
    /**
     * Gateway session ID that the request for this change named, only in direct messages and groups. Fluxer leaves it out
     * of community events and names it session_id
     */
    readonly sessionId?: string
}

/** One reaction addition or removal delivered by Fluxer.
 * The `userId` field identifies the user whose reaction changed. Another account can perform the removal
 *
 * @category Events and collectors
 */
export interface MessageReaction extends ReactionTarget {
    /** Account ID of the user whose reaction was added or removed */
    readonly userId: string
    /** Emoji whose reaction changed */
    readonly emoji: ReactionEmoji
    /**
     * Whether this observation was a reaction addition or removal.
     * Present on observations collected by `messages.collectReactions` with `includeRemovals: true`, and absent on
     * addition-only collectors and direct gateway events where the event name already carries the direction
     */
    readonly action?: "add" | "remove"
    /**
     * Community membership of the user whose reaction changed, as Fluxer attached it to the event from the community's
     * current state at dispatch time. It is a frozen observation, omitted in direct messages, for users who left the
     * community, and when the member Fluxer sent does not decode or comes without the user's name, which never costs the
     * event itself.
     * With the members cache enabled, the SDK also stores this member there, completing a nameless one from the member
     * already cached for the user, and dropping the cached member when the one sent does not decode
     */
    readonly member?: GuildMember
}

/** Notice that every reaction using one emoji was cleared from a message.
 * The affected users are not listed
 *
 * @category Events and collectors
 */
export interface MessageReactionEmojiRemoval extends ReactionTarget {
    /** Emoji whose reactions were cleared */
    readonly emoji: ReactionEmoji
}

/** Reaction additions grouped by Fluxer into one messageReactionAddMany event.
 * Entries retain received order. This does not also emit messageReactionAdd for each entry.
 * Subscribe to both addition events when both forms are needed. Reaction collectors already accept both.
 * A batch counts as one queued event, and its full received JSON counts toward the pending-byte budget.
 * The SDK does not ask Fluxer to batch events or fill in changes Fluxer did not send
 *
 * @category Events and collectors
 */
export interface MessageReactionBatch extends ReactionTarget {
    /** Frozen additions on the target message, in received order */
    readonly reactions: readonly {
        /** Account ID whose reaction was added */
        readonly userId: string
        /** Emoji used for this addition */
        readonly emoji: ReactionEmoji
        /**
         * Community membership of the user whose reaction was added, as Fluxer attached it when the batch has guildId.
         * Omitted in direct messages, for users who left the community, and when the member Fluxer sent does not decode
         * or comes without the user's name, which never costs the event itself.
         * With the members cache enabled, the SDK also stores each decoded member there, completing a nameless one from
         * the member already cached for the user, and dropping the cached member when the one sent does not decode
         */
        readonly member?: GuildMember
    }[]
}

/**
 * Normalized reaction emoji parsed from a Unicode string, custom emoji markup, ReactionEmoji or GuildEmoji
 *
 * @category Messages
 */
export type ParsedReactionEmoji =
    | {
          /** Identifies a Unicode reaction emoji */
          readonly kind: "unicode"
          /** Unicode emoji text as requests send it, trimmed and without U+000C and U+202E. A U+FE0F variation selector stays */
          readonly name: string
      }
    | {
          /** Identifies a custom community reaction emoji */
          readonly kind: "custom"
          /** Custom emoji name */
          readonly name: string
          /** Decimal custom emoji ID */
          readonly id: string
          /** Whether the custom emoji was marked animated, false when unspecified */
          readonly animated: boolean
      }

/**
 * Methods of the reactions helper, which normalizes, parses, compares and encodes reaction emojis without network requests
 *
 * @category Messages
 */
export type ReactionHelpers = Readonly<{
    /**
     * Normalize a Unicode reaction emoji string for comparison by removing U+000C, U+202E and U+FE0F variation selectors
     * and trimming surrounding whitespace, so spellings such as `"⭐"` and `"⭐\ufe0f"` compare equal.
     * Fluxer stores the two spellings as separate reactions, so pass the original emoji to reaction requests, not this
     * result. Throws HelperError for non-string input
     */
    normalizeUnicode(value: string): string
    /**
     * Parse a Unicode string, custom emoji markup (`<:name:id>` or `<a:name:id>`), ReactionEmoji or GuildEmoji into a
     * frozen ParsedReactionEmoji, or return undefined when the input is malformed or unsupported.
     * A Unicode name keeps U+FE0F, as Fluxer stores it
     */
    parse(input: ReactionEmojiInput): ParsedReactionEmoji | undefined
    /**
     * Build a canonical, unambiguous string key (`"unicode:<normalized>"` or `"custom:<id>"`) for deduplicating or
     * indexing reaction emojis in a Map or Set, or return undefined for invalid input.
     * Unicode spellings with and without U+FE0F share one key, although Fluxer counts them as separate reactions
     */
    key(input: ReactionEmojiInput): string | undefined
    /**
     * Return whether two reaction emoji inputs refer to the same reaction identity: Custom emojis match by decimal ID
     * regardless of name or animation flag, and Unicode emojis match by normalized text without U+FE0F variation
     * selectors. Returns false when either input is invalid
     */
    matches(left: ReactionEmojiInput, right: ReactionEmojiInput): boolean
    /**
     * Encode a reaction emoji input into the URL-encoded Fluxer route path segment (`encodeURIComponent(name)` for
     * Unicode or `encodeURIComponent("name:id")` for custom emoji), or return undefined when the input is invalid.
     * A U+FE0F variation selector is kept, because Fluxer treats the two spellings as separate reactions
     */
    encode(input: ReactionEmojiInput): string | undefined
}>

const reactionNameValid = (value: unknown): value is string =>
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    value.isWellFormed() &&
    // oxlint-disable-next-line no-control-regex -- rejects control characters and spaces in emoji names
    !/[\x00-\x20\x7f]/.test(value)

const customEmojiMarkupPattern = /^<(a?):([A-Za-z0-9_-]{1,32}):([0-9]+)>$/u
const customEmojiNamePattern = /^[A-Za-z0-9_-]{1,32}$/

/** Loose spelling for comparisons only: Fluxer keeps U+FE0F and stores each spelling as its own reaction
 * (fluxer_api/src/api/channel/services/interaction/MessageReactionService.ts:373-380 at dceea4e2)
 */
function normalizeUnicodeText(value: string): string {
    return normalizeText(value).replaceAll("\ufe0f", "")
}

/** Validate a Unicode reaction emoji string and normalize it as Fluxer's route does, keeping U+FE0F */
function parseUnicodeReaction(value: unknown): ParsedReactionEmoji | undefined {
    if (typeof value !== "string") return undefined
    const normalized = normalizeText(value)
    if (!reactionNameValid(normalized) || normalized.length > 64 || /[%/:<>]/.test(normalized)) return undefined
    return Object.freeze({ kind: "unicode" as const, name: normalized })
}

/** Parse any supported ReactionEmojiInput into a frozen ParsedReactionEmoji */
function parseReactionInput(value: ReactionEmojiInput): ParsedReactionEmoji | undefined {
    if (typeof value === "string") {
        if (!value.startsWith("<")) return parseUnicodeReaction(value)
        const match = customEmojiMarkupPattern.exec(value)
        if (!match) return undefined
        const id = inputId(match[3])
        if (id === undefined) return undefined
        return Object.freeze({
            kind: "custom" as const,
            name: match[2]!,
            id,
            animated: match[1] === "a",
        })
    }
    if (!record(value)) return undefined
    const obj: Record<string, unknown> = value
    const hasGuildId = "guildId" in obj
    const hasAnimated = "animated" in obj
    const guildId = hasGuildId ? obj.guildId : undefined
    const animated = hasAnimated ? obj.animated : undefined
    const snapshot = hasGuildId && hasAnimated && inputId(guildId) !== undefined && typeof animated === "boolean"
    const allowCloning = snapshot ? obj.allowCloning : undefined
    const metadata = snapshot && typeof allowCloning === "boolean"
    if (
        Object.keys(obj).some(
            (key) =>
                ![
                    "name",
                    "id",
                    "animated",
                    ...(snapshot ? ["guildId", "creatorId", "nsfw"] : []),
                    ...(metadata ? ["allowCloning"] : []),
                ].includes(key),
        )
    )
        return undefined
    if (snapshot && obj.nsfw !== undefined && typeof obj.nsfw !== "boolean") return undefined
    const rawId = obj.id
    const isUnicode = rawId === undefined || rawId === null
    if (snapshot && isUnicode) return undefined
    if (animated !== undefined && animated !== null && typeof animated !== "boolean") return undefined
    if (isUnicode && animated === true) return undefined
    const nameValue = obj.name
    if (isUnicode) return parseUnicodeReaction(nameValue)
    const id = inputId(rawId)
    if (typeof nameValue !== "string" || !customEmojiNamePattern.test(nameValue) || id === undefined) return undefined
    return Object.freeze({
        kind: "custom" as const,
        name: nameValue,
        id,
        animated: animated === true,
    })
}

/**
 * Pure helpers for normalizing, parsing, matching and encoding Unicode and custom Fluxer reaction emojis without a client
 *
 * @category Messages
 */
export const reactions: ReactionHelpers = Object.freeze({
    normalizeUnicode(value: string): string {
        if (typeof value !== "string") throw new HelperError("reactions.normalizeUnicode", "text")
        return normalizeUnicodeText(value)
    },
    parse: parseReactionInput,
    key(input: ReactionEmojiInput): string | undefined {
        const parsed = parseReactionInput(input)
        if (parsed === undefined) return undefined
        return parsed.kind === "unicode" ? `unicode:${normalizeUnicodeText(parsed.name)}` : `custom:${parsed.id}`
    },
    matches(left: ReactionEmojiInput, right: ReactionEmojiInput): boolean {
        const a = parseReactionInput(left)
        const b = parseReactionInput(right)
        if (a === undefined || b === undefined || a.kind !== b.kind) return false
        return a.kind === "unicode"
            ? normalizeUnicodeText(a.name) === normalizeUnicodeText((b as { readonly name: string }).name)
            : a.id === (b as { readonly id: string }).id
    },
    encode(input: ReactionEmojiInput): string | undefined {
        const parsed = parseReactionInput(input)
        if (parsed === undefined) return undefined
        return encodeURIComponent(parsed.kind === "unicode" ? parsed.name : `${parsed.name}:${parsed.id}`)
    },
})
