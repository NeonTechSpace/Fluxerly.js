import { err, ok, type Result } from "neverthrow"
import {
    type CustomEmojiMarkup,
    type DisplayHelpers,
    type HelperError,
    type LinkHelpers,
    type Mention,
    type PermissionBitHelpers,
    type PureResult,
    type TimestampMarkup,
    type TimestampStyle,
    display as sharedDisplay,
    format as sharedFormat,
    links as sharedLinks,
    permissionBits as sharedPermissionBits,
    snowflakes as sharedSnowflakes,
} from "#sdk/helpers"
import { colors as sharedColors, type ColorInput, type RgbColor } from "#sdk/colors"
import { type TextHelpers, text as sharedText } from "#sdk/text"
import {
    type AssetHelpers,
    type AssetUrlError,
    type AssetUrlOptions,
    type ProfileBadgeAssetUrlOptions,
    type StickerAssetUrlOptions,
    assets as sharedAssets,
    tryAssets as sharedTryAssets,
} from "#sdk/assets"
import type { GuildEmoji, GuildSticker } from "#sdk/expressions"
import type { Guild, GuildMember, GuildRole } from "#sdk/guilds"
import type { SoundboardSound } from "#sdk/soundboard"
import type { DirectMessageChannel, ProfileBadge, User, UserProfileFields } from "#sdk/users"
import type { Webhook } from "#sdk/webhooks"

function toResult<A, E>(outcome: PureResult<A, E>): Result<A, E> {
    return outcome.ok ? ok(outcome.value) : err(outcome.error)
}

/**
 * Methods of the format helper, which creates and reads mention, timestamp and custom-emoji markup and escapes Markdown.
 * Most methods return plain values and throw HelperError for invalid input.
 * The try-prefixed parsers accept untrusted text and return a Result instead of throwing
 *
 * @category Builders and formatting
 */
export type FormatHelpers = Readonly<{
    /**
     * Add backslashes so text is treated literally by Fluxer's markup parser, for example escaping `**bold**`.
     * Returns the escaped string immediately and throws HelperError for non-string input.
     * It does not change a message's `allowedMentions` or enable notifications
     */
    escapeMarkdown: (value: string) => string
    /**
     * Wrap text in a fenced Markdown code block whose opening and closing backtick fence is strictly longer than any
     * backtick run inside the text (at least three backticks).
     * Text over 1,000 lines becomes several blocks, because Fluxer shows a longer one as plain text with working mentions.
     * Pass an optional language tag without backticks or line breaks.
     * Throws HelperError for non-string text or an invalid language tag
     */
    codeBlock: (value: string, language?: string) => string
    /**
     * Wrap text in an inline Markdown code span that shows it exactly as it is, including backticks, backslashes and
     * spaces, so nothing in it formats, links or mentions.
     * Text with one backtick between other characters gets two backticks around it, and any other backtick is escaped,
     * because Fluxer reads three or more backticks in a row as a code block.
     *
     * Three kinds of text have no exact form in Fluxer: Each line break becomes a space, because a span ends with its line.
     * Text that takes more than 4,096 UTF-8 bytes becomes several spans with a space between them.
     * Text without a visible character, such as an empty string, shows two plain backticks around it.
     * Form feeds and U+202E are left out, as Fluxer removes them from messages.
     * Keep bold, italic and other marks away from the span, because Fluxer lets `**` or a similar mark inside the code end them.
     * Put a space between the span and a link or another span before it, because their characters would otherwise run together.
     * Throws HelperError for non-string input
     */
    inlineCode: (value: string) => string
    /**
     * Format a finite nonnegative duration in milliseconds as a concise human-readable string such as `"450ms"`,
     * `"1.5s"`, `"2m 30s"` or `"1d 2h 3m 4s"`.
     * Throws HelperError for negative, non-finite or non-number input
     */
    duration: (ms: number) => string
    /**
     * Remove user (`<@id>`, `<@!id>`), role (`<@&id>`) and mass (`@everyone`, `@here`) mention tokens from text,
     * repeating until none remain so nested inputs cannot re-form a mention.
     * Channel links (`<#id>`), surrounding whitespace and `allowedMentions` settings are unchanged.
     * Throws HelperError for non-string input
     */
    stripMentions: (value: string) => string
    /**
     * Create `<@id>` text for a decimal user ID, such as `<@123>`, and return it directly.
     * Throws HelperError when the ID is not a valid decimal-string snowflake.
     * This does not look up the user, and allowedMentions must be set separately to request a notification
     */
    userMention: (id: string) => string
    /**
     * Create `<@&id>` text for a decimal role ID, such as `<@&123>`, and return it directly.
     * Throws HelperError for an invalid ID.
     * Role members are not notified merely because this text appears in a message, and allowedMentions must be set separately
     */
    roleMention: (id: string) => string
    /**
     * Create `<#id>` text linking to a channel, such as `<#123>`, and return it directly.
     * Throws HelperError for an invalid decimal-string ID, and no channel lookup occurs
     */
    channelMention: (id: string) => string
    /**
     * Read a string containing exactly one user, role or channel mention into a frozen `{ kind, id }` object.
     * Both `<@id>` and `<@!id>` produce kind `"user"`.
     * Throws HelperError for surrounding text, malformed markup or an invalid decimal ID.
     * For text received from users, use tryParseMention, which reports the same HelperError without throwing
     */
    parseMention: (value: string) => Mention
    /**
     * Read a mention with the same rules as parseMention, but report invalid text without throwing.
     * The default API returns a Result holding the frozen `{ kind, id }` object or HelperError.
     * The native API returns an Effect that reads the text when run and fails with HelperError.
     * Use it for text received from users or other untrusted sources
     */
    tryParseMention: (value: string) => Result<Mention, HelperError>
    /**
     * Create `<t:seconds:style>` message text from a Date, which Fluxer displays in the reader's local time.
     * The style defaults to ShortDateTime, and milliseconds are dropped.
     * The whole Unix second must be from 1 through 8_640_000_000_000.
     * Throws HelperError for an invalid Date, a time outside that range or an unsupported style.
     * The input Date is not changed
     */
    timestamp: (value: Date, style?: TimestampStyle) => string
    /**
     * Read exactly one `<t:seconds:style>` or `<t:seconds>` string into a frozen object with a new Date and style.
     * A missing style becomes ShortDateTime.
     * The Date has whole-second precision.
     * Throws HelperError for malformed markup, nonpositive seconds or dates outside JavaScript's range.
     * For text received from users, use tryParseTimestamp, which reports the same HelperError without throwing
     */
    parseTimestamp: (value: string) => TimestampMarkup
    /**
     * Read timestamp markup with the same rules as parseTimestamp, but report invalid text without throwing.
     * The default API returns a Result holding the frozen date and style or HelperError.
     * The native API returns an Effect that reads the text when run and fails with HelperError.
     * Use it for text received from users or other untrusted sources
     */
    tryParseTimestamp: (value: string) => Result<TimestampMarkup, HelperError>
    /**
     * Create `<:name:id>` text, or `<a:name:id>` when animated is true.
     * A GuildEmoji can be passed directly.
     * Throws HelperError for invalid names, IDs or animation values.
     * This does not upload or look up an emoji
     */
    customEmoji: (input: CustomEmojiMarkup) => string
    /**
     * Read exactly one `<:name:id>` or `<a:name:id>` string into frozen name, ID and animated fields.
     * Throws HelperError for malformed markup.
     * This does not resolve shortcodes such as `:smile:` or parse Unicode emoji.
     * For text received from users, use tryParseCustomEmoji, which reports the same HelperError without throwing
     */
    parseCustomEmoji: (value: string) => CustomEmojiMarkup
    /**
     * Read custom-emoji markup with the same rules as parseCustomEmoji, but report invalid text without throwing.
     * The default API returns a Result holding the frozen name, ID and animated fields or HelperError.
     * The native API returns an Effect that reads the text when run and fails with HelperError.
     * Use it for text received from users or other untrusted sources
     */
    tryParseCustomEmoji: (value: string) => Result<CustomEmojiMarkup, HelperError>
}>

/**
 * Create Fluxer markup for mentions, timestamps, custom emoji and Markdown escaping.
 * Use these helpers when building message content, without creating a client or making a request.
 * Helpers return plain values and throw HelperError for invalid input, which indicates a programming mistake.
 * For text received from users, tryParseMention, tryParseTimestamp and tryParseCustomEmoji return a Result instead of throwing.
 * Check isOk() before reading value, or isErr() before reading error.
 * A mention in the text does not enable notifications, which are controlled by allowedMentions when sending
 *
 * @category Builders and formatting
 */
export const format: FormatHelpers = /* @__PURE__ */ Object.freeze({
    escapeMarkdown: sharedFormat.escapeMarkdown,
    codeBlock: sharedFormat.codeBlock,
    inlineCode: sharedFormat.inlineCode,
    duration: sharedFormat.duration,
    stripMentions: sharedFormat.stripMentions,
    userMention: sharedFormat.userMention,
    roleMention: sharedFormat.roleMention,
    channelMention: sharedFormat.channelMention,
    parseMention: sharedFormat.parseMention,
    tryParseMention: (value: string) => toResult(sharedFormat.tryParseMention(value)),
    timestamp: sharedFormat.timestamp,
    parseTimestamp: sharedFormat.parseTimestamp,
    tryParseTimestamp: (value: string) => toResult(sharedFormat.tryParseTimestamp(value)),
    customEmoji: sharedFormat.customEmoji,
    parseCustomEmoji: sharedFormat.parseCustomEmoji,
    tryParseCustomEmoji: (value: string) => toResult(sharedFormat.tryParseCustomEmoji(value)),
})

/**
 * Methods of the snowflakes helper, which reads and converts decimal Fluxer IDs without losing precision
 *
 * @category Builders and formatting
 */
export type SnowflakeHelpers = Readonly<{
    /**
     * Return true for a decimal string from `"0"` through `"9223372036854775807"`, with no extra leading zeroes.
     * Surrounding whitespace is allowed, as Fluxer trims IDs, and every helper that takes an ID uses the trimmed ID.
     * Returns false immediately for numbers, inner whitespace and invalid strings, without converting through Number or failing
     */
    isValid: (value: unknown) => value is string
    /**
     * Convert a valid decimal-string ID to bigint without losing precision.
     * Throws HelperError for an invalid ID.
     * For IDs received from users, use tryParse, which reports the same HelperError without throwing
     */
    parse: (value: string) => bigint
    /**
     * Convert a decimal-string ID with the same rules as parse, but report an invalid ID without throwing.
     * The default API returns a Result holding the bigint or HelperError.
     * The native API returns an Effect that reads the ID when run and fails with HelperError.
     * Use it for IDs received from users or other untrusted sources
     */
    tryParse: (value: string) => Result<bigint, HelperError>
    /**
     * Return a new UTC Date for the creation time encoded in an ID.
     * Throws HelperError for an invalid ID.
     * This decodes the ID's high 41 timestamp bits relative to 2015-01-01 UTC, and does not fetch the resource or prove it is visible
     */
    createdAt: (value: string) => Date
    /**
     * Decode the UTC creation Date of a decimal-string ID with the same rules as createdAt, but report an invalid ID without throwing.
     * The default API returns a Result holding the Date or HelperError.
     * The native API returns an Effect that reads the ID when run and fails with HelperError.
     * Use it for IDs received from users or other untrusted sources
     */
    tryCreatedAt: (value: string) => Result<Date, HelperError>
    /**
     * Make the smallest ID for a Date's exact UTC millisecond, useful as a time-based pagination boundary.
     * Throws HelperError for an invalid Date, a date before 2015-01-01 UTC or a result outside the ID range.
     * This does not create a resource.
     * Whether the boundary is included depends on the endpoint using it
     */
    boundary: (value: Date) => string
    /**
     * Return the shard that receives a community's gateway events when the bot runs totalShards shards.
     * Fluxer calls a community a guild, so the first argument is a guild ID.
     * Fluxer routes each community with (guildId >> 22) % totalShards, and this helper applies the same formula.
     * Use it to find which process owns a community when shards run in several processes.
     * Throws HelperError for an invalid ID or a totalShards outside 1 through 16,384.
     * It does not check whether the bot belongs to that community
     */
    shardFor: (guildId: string, totalShards: number) => number
}>

/**
 * Read and convert Fluxer's IDs, called snowflakes, without losing integer precision.
 * Keep IDs as decimal strings rather than JavaScript numbers.
 * Conversions return plain values and throw HelperError for an invalid ID or Date.
 * For IDs received from users, tryParse and tryCreatedAt return a Result instead of throwing
 *
 * @category Builders and formatting
 */
export const snowflakes: SnowflakeHelpers = /* @__PURE__ */ Object.freeze({
    isValid: sharedSnowflakes.isValid,
    parse: sharedSnowflakes.parse,
    tryParse: (value: string) => toResult(sharedSnowflakes.tryParse(value)),
    createdAt: sharedSnowflakes.createdAt,
    tryCreatedAt: (value: string) => toResult(sharedSnowflakes.tryCreatedAt(value)),
    boundary: sharedSnowflakes.boundary,
    shardFor: sharedSnowflakes.shardFor,
})

/**
 * Choose a display name from supplied user or member data.
 * No account request or cache lookup is made
 *
 * @category Builders and formatting
 */
export const display: DisplayHelpers = sharedDisplay

/**
 * Build and inspect raw permission flags with bigint values.
 * Use from to combine named permissions, missing to find absent names, and toDecimal to produce a decimal string.
 * Each helper returns a plain value and throws HelperError for unknown names or bits outside the unsigned 64-bit range.
 * These helpers inspect flags only, not whether Fluxer will allow a particular action
 *
 * @category Roles and permissions
 */
export const permissionBits: PermissionBitHelpers = sharedPermissionBits

/**
 * Methods of the colors helper, which converts RGB numbers, hex strings and tuples.
 * Most methods return plain values and throw HelperError for invalid input.
 * The tryParse method accepts untrusted input and returns a Result instead of throwing
 *
 * @category Builders and formatting
 */
export type ColorHelpers = Readonly<{
    /**
     * Convert a six-digit hexadecimal string, an RGB array of three integer channels from 0 through 255, or a color number to the integer used by embeds and roles.
     * The leading `#` is optional.
     * CSS names, three-digit shorthand, alpha channels and surrounding whitespace are rejected.
     * Values are never rounded or clamped, and invalid input throws HelperError.
     * For colors received from users, use tryParse, which reports the same HelperError without throwing
     */
    parse: (value: ColorInput) => number
    /**
     * Convert a color with the same rules as parse, but report invalid input without throwing.
     * The default API returns a Result holding the color integer or HelperError.
     * The native API returns an Effect that reads the input when run and fails with HelperError.
     * Use it for colors received from users or other untrusted sources
     */
    tryParse: (value: ColorInput) => Result<number, HelperError>
    /**
     * Turn a color integer into a lowercase six-digit string such as `"#000001"`, including leading zeroes.
     * Accepts only integers from 0 through 0xffffff, not the strings or arrays accepted by `parse`.
     * Throws HelperError for invalid numbers
     */
    toHex: (value: number) => string
    /**
     * Split a color integer into a new frozen `[red, green, blue]` array, each from 0 through 255.
     * Accepts only integers from 0 through 0xffffff.
     * Throws HelperError for invalid numbers
     */
    toRgb: (value: number) => RgbColor
}>

/**
 * Convert supported RGB numbers, six-digit hex strings and RGB tuples into colors.
 * Invalid input throws HelperError rather than being converted automatically.
 * For colors received from users, tryParse returns a Result instead of throwing.
 * No client or network request is needed
 *
 * @category Builders and formatting
 */
export const colors: ColorHelpers = /* @__PURE__ */ Object.freeze({
    parse: sharedColors.parse,
    tryParse: (value: ColorInput) => toResult(sharedColors.tryParse(value)),
    toHex: sharedColors.toHex,
    toRgb: sharedColors.toRgb,
})

/**
 * Split a string into frozen pieces without dropping its text, or truncate it to a length with a marker. Each lone surrogate becomes U+FFFD first.
 * The maxLength option of split and truncate counts UTF-16 code units, as JavaScript string.length does.
 * Cuts fall between visible characters, so a piece or truncated string can be shorter than maxLength. Only split cuts inside a single character, and only one longer than maxLength. Truncate returns the suffix alone when its first character does not fit before the suffix.
 * The pieces or the truncated string are returned directly, and invalid text or options throw HelperError.
 * Pass keepCodeBlocks to split for Markdown, so code blocks that are cut close and open again. Truncate does not repair Markdown.
 * These helpers do not send the result
 *
 * @category Builders and formatting
 */
export const text: TextHelpers = sharedText

/**
 * Build links to Fluxer channels, direct messages, messages and bot installation pages.
 * These helpers use hosted Fluxer URLs on fluxer.com.
 * Each helper returns the URL directly, and invalid route inputs throw HelperError.
 * Building a link does not check access or install the bot
 *
 * @category Builders and formatting
 */
export const links: LinkHelpers = sharedLinks

/**
 * Build hosted Fluxer URLs for avatars, banners, community images, emoji and stickers.
 * Calls return the URL, null or undefined directly and throw AssetUrlError for invalid input.
 * They do not download the image or need a client.
 * Use client.instance.resolve() for helpers tied to a self-hosted instance instead.
 * Member avatar and banner helpers read only guildId, userId and the chosen image hash.
 * The displayMemberAvatar helper also reads profileFlags to choose the fallback image
 *
 * @category Builders and formatting
 */
export const assets: AssetHelpers = sharedAssets

/**
 * Methods of the non-throwing tryAssets helper, mirroring assets for untrusted or partially validated inputs.
 * Each method validates targets, IDs, hashes and options without throwing and returns a Result holding the URL, null,
 * undefined or AssetUrlError
 *
 * @category Builders and formatting
 */
export type TryAssetHelpers = Readonly<{
    /**
     * Build an account-banner URL from a users.fetchProfile result with the same rules as assets.userBanner, reporting invalid input without throwing.
     * The default API returns a Result holding the URL, null or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    userBanner: (
        profile: Readonly<{
            /** Account identity from users.fetchProfile, used to select the banner's owner */
            user: Pick<User, "id">
            /** Observed banner hash, or null when this profile response does not provide one */
            profile: Pick<UserProfileFields, "banner">
        }>,
        options?: AssetUrlOptions,
    ) => Result<string | null, AssetUrlError>
    /**
     * Build the user's custom-avatar URL with the same rules as assets.avatar, reporting invalid input without throwing.
     * The default API returns a Result holding the URL, null or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    avatar: (user: Pick<User, "id" | "avatar">, options?: AssetUrlOptions) => Result<string | null, AssetUrlError>
    /**
     * Build Fluxer's static default-avatar URL with the same rules as assets.defaultAvatar, reporting invalid input without throwing.
     * The default API returns a Result holding the URL or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    defaultAvatar: (userId: string) => Result<string, AssetUrlError>
    /**
     * Build a displayable user avatar URL with the same rules as assets.displayAvatar, reporting invalid input without throwing.
     * The default API returns a Result holding the URL or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    displayAvatar: (user: Pick<User, "id" | "avatar">, options?: AssetUrlOptions) => Result<string, AssetUrlError>
    /**
     * Build the member's community avatar URL with the same rules as assets.memberAvatar, reporting invalid input without throwing.
     * The default API returns a Result holding the URL, null, undefined or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    memberAvatar: (
        member: Pick<GuildMember, "guildId" | "userId" | "avatar">,
        options?: AssetUrlOptions,
    ) => Result<string | null | undefined, AssetUrlError>
    /**
     * Build the member's community banner URL with the same rules as assets.memberBanner, reporting invalid input without throwing.
     * The default API returns a Result holding the URL, null, undefined or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    memberBanner: (
        member: Pick<GuildMember, "guildId" | "userId" | "banner">,
        options?: AssetUrlOptions,
    ) => Result<string | null | undefined, AssetUrlError>
    /**
     * Choose a community display avatar URL with the same rules as assets.displayMemberAvatar, reporting invalid input without throwing.
     * The default API returns a Result holding the URL, undefined or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    displayMemberAvatar: (
        user: Pick<User, "id" | "avatar">,
        member: Pick<GuildMember, "guildId" | "userId" | "avatar" | "profileFlags">,
        options?: AssetUrlOptions,
    ) => Result<string | undefined, AssetUrlError>
    /**
     * Choose a community display banner URL with the same rules as assets.displayMemberBanner, reporting invalid input without throwing.
     * The default API returns a Result holding the URL, null, undefined or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    displayMemberBanner: (
        profile: Readonly<{
            /** Account identity from users.fetchProfile, used to verify the banner's owner */
            user: Pick<User, "id">
            /** Observed account banner hash, or null when absent or withheld */
            profile: Pick<UserProfileFields, "banner">
        }>,
        member: Pick<GuildMember, "guildId" | "userId" | "banner" | "profileFlags">,
        options?: AssetUrlOptions,
    ) => Result<string | null | undefined, AssetUrlError>
    /**
     * Build a group direct-message icon URL with the same rules as assets.directMessageIcon, reporting invalid input without throwing.
     * The default API returns a Result holding the URL, null or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    directMessageIcon: (
        channel: Pick<DirectMessageChannel, "id" | "icon">,
        options?: AssetUrlOptions,
    ) => Result<string | null, AssetUrlError>
    /**
     * Build a webhook avatar URL with the same rules as assets.webhookAvatar, reporting invalid input without throwing.
     * The default API returns a Result holding the URL, null or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    webhookAvatar: (
        webhook: Pick<Webhook, "id" | "avatar">,
        options?: AssetUrlOptions,
    ) => Result<string | null, AssetUrlError>
    /**
     * Resolve a ProfileBadge image URL with the same rules as assets.profileBadge, reporting invalid input without throwing.
     * The default API returns a Result holding the URL, null or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    profileBadge: (
        badge: Pick<ProfileBadge, "asset" | "assetUrl" | "smallAsset">,
        options?: ProfileBadgeAssetUrlOptions,
    ) => Result<string | null, AssetUrlError>
    /**
     * Build a role icon URL with the same rules as assets.roleIcon, reporting invalid input without throwing.
     * The default API returns a Result holding the URL, null, undefined or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    roleIcon: (
        role: Pick<GuildRole, "id" | "icon">,
        options?: AssetUrlOptions,
    ) => Result<string | null | undefined, AssetUrlError>
    /**
     * Build a community icon URL with the same rules as assets.guildIcon, reporting invalid input without throwing.
     * The default API returns a Result holding the URL, null, undefined or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    guildIcon: (
        guild: Pick<Guild, "id" | "icon">,
        options?: AssetUrlOptions,
    ) => Result<string | null | undefined, AssetUrlError>
    /**
     * Build a community banner URL with the same rules as assets.guildBanner, reporting invalid input without throwing.
     * The default API returns a Result holding the URL, null, undefined or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    guildBanner: (
        guild: Pick<Guild, "id" | "banner">,
        options?: AssetUrlOptions,
    ) => Result<string | null | undefined, AssetUrlError>
    /**
     * Build a community invite-splash URL with the same rules as assets.guildSplash, reporting invalid input without throwing.
     * The default API returns a Result holding the URL, null, undefined or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    guildSplash: (
        guild: Pick<Guild, "id" | "splash">,
        options?: AssetUrlOptions,
    ) => Result<string | null | undefined, AssetUrlError>
    /**
     * Build a community embedded-invite splash URL with the same rules as assets.guildEmbedSplash, reporting invalid input without throwing.
     * The default API returns a Result holding the URL, null, undefined or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    guildEmbedSplash: (
        guild: Pick<Guild, "id" | "embedSplash">,
        options?: AssetUrlOptions,
    ) => Result<string | null | undefined, AssetUrlError>
    /**
     * Build a custom-emoji image URL with the same rules as assets.emoji, reporting invalid input without throwing.
     * The default API returns a Result holding the URL or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    emoji: (emoji: Pick<GuildEmoji, "id" | "animated">, options?: AssetUrlOptions) => Result<string, AssetUrlError>
    /**
     * Build a custom-sticker URL with the same rules as assets.sticker, reporting invalid input without throwing.
     * The default API returns a Result holding the URL or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    sticker: (
        sticker: Pick<GuildSticker, "id" | "animated">,
        options?: StickerAssetUrlOptions,
    ) => Result<string, AssetUrlError>
    /**
     * Build the address of a soundboard sound's audio file with the same rules as assets.soundboardSound, reporting invalid input without throwing.
     * The default API returns a Result holding the URL or AssetUrlError.
     * The native API returns an Effect that builds the URL when run and fails with AssetUrlError
     */
    soundboardSound: (sound: Pick<SoundboardSound, "id">) => Result<string, AssetUrlError>
}>

/**
 * Non-throwing counterpart of assets for hosted Fluxer URLs.
 * Every method applies the same local validation as assets and returns a Result holding the URL, null, undefined or
 * AssetUrlError instead of throwing. No network request occurs
 *
 * @category Builders and formatting
 */
export const tryAssets: TryAssetHelpers = /* @__PURE__ */ Object.freeze({
    userBanner: (...input: Parameters<typeof sharedTryAssets.userBanner>) =>
        toResult(sharedTryAssets.userBanner(...input)),
    avatar: (...input: Parameters<typeof sharedTryAssets.avatar>) => toResult(sharedTryAssets.avatar(...input)),
    defaultAvatar: (userId: string) => toResult(sharedTryAssets.defaultAvatar(userId)),
    displayAvatar: (...input: Parameters<typeof sharedTryAssets.displayAvatar>) =>
        toResult(sharedTryAssets.displayAvatar(...input)),
    memberAvatar: (...input: Parameters<typeof sharedTryAssets.memberAvatar>) =>
        toResult(sharedTryAssets.memberAvatar(...input)),
    memberBanner: (...input: Parameters<typeof sharedTryAssets.memberBanner>) =>
        toResult(sharedTryAssets.memberBanner(...input)),
    displayMemberAvatar: (...input: Parameters<typeof sharedTryAssets.displayMemberAvatar>) =>
        toResult(sharedTryAssets.displayMemberAvatar(...input)),
    displayMemberBanner: (...input: Parameters<typeof sharedTryAssets.displayMemberBanner>) =>
        toResult(sharedTryAssets.displayMemberBanner(...input)),
    directMessageIcon: (...input: Parameters<typeof sharedTryAssets.directMessageIcon>) =>
        toResult(sharedTryAssets.directMessageIcon(...input)),
    webhookAvatar: (...input: Parameters<typeof sharedTryAssets.webhookAvatar>) =>
        toResult(sharedTryAssets.webhookAvatar(...input)),
    profileBadge: (...input: Parameters<typeof sharedTryAssets.profileBadge>) =>
        toResult(sharedTryAssets.profileBadge(...input)),
    roleIcon: (...input: Parameters<typeof sharedTryAssets.roleIcon>) => toResult(sharedTryAssets.roleIcon(...input)),
    guildIcon: (...input: Parameters<typeof sharedTryAssets.guildIcon>) =>
        toResult(sharedTryAssets.guildIcon(...input)),
    guildBanner: (...input: Parameters<typeof sharedTryAssets.guildBanner>) =>
        toResult(sharedTryAssets.guildBanner(...input)),
    guildSplash: (...input: Parameters<typeof sharedTryAssets.guildSplash>) =>
        toResult(sharedTryAssets.guildSplash(...input)),
    guildEmbedSplash: (...input: Parameters<typeof sharedTryAssets.guildEmbedSplash>) =>
        toResult(sharedTryAssets.guildEmbedSplash(...input)),
    emoji: (...input: Parameters<typeof sharedTryAssets.emoji>) => toResult(sharedTryAssets.emoji(...input)),
    sticker: (...input: Parameters<typeof sharedTryAssets.sticker>) => toResult(sharedTryAssets.sticker(...input)),
    soundboardSound: (...input: Parameters<typeof sharedTryAssets.soundboardSound>) =>
        toResult(sharedTryAssets.soundboardSound(...input)),
})
