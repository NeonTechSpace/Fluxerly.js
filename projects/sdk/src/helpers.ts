import { FluxerlyError, operationDetails } from "./errors.js"
import { operationErrorMessage } from "./api-errors.js"
import { Permissions } from "./internal/permissions-constants.js"
import { TimestampStyles, type TimestampStyle } from "./internal/timestamp-styles.js"
import type { GuildMember } from "./guilds.js"
import type { PermissionOverwrite } from "./channels.js"
import type { User } from "./users.js"
import type { MessageReference } from "./messages.js"
import { permissionLabel } from "./internal/permission-labels.js"
import { inputId } from "./internal/decode/primitives.js"
import { codeBlockLines, codeSpanBytes, hasVisibleText } from "./internal/markdown-code.js"

const snowflakeEpochMs = 1_420_070_400_000n
const snowflakeTimestampShift = 22n
const largestSnowflake = (1n << 63n) - 1n
const largestPermissionBits = (1n << 64n) - 1n
const largestTimestampSeconds = 8_640_000_000_000
const maximumShardCount = 16_384
const markdownEscapable = /[[\]()\\*_~`@#\-|:<>]/gu
const mentionTokenPattern = /<@!?[0-9]+>|<@&[0-9]+>|@(?:everyone|here)/gu

/**
 * Zero-dependency result union used internally by pure helper cores and converted to Result or Effect at API boundaries
 *
 * @internal
 */
export type PureResult<A, E> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: E }

/**
 * Construct a successful PureResult
 *
 * @internal
 */
export function pureOk<A>(value: A): PureResult<A, never> {
    return { ok: true, value }
}

/**
 * Construct a failed PureResult
 *
 * @internal
 */
export function pureErr<E>(error: E): PureResult<never, E> {
    return { ok: false, error }
}

export { TimestampStyles, type TimestampStyle } from "./internal/timestamp-styles.js"

/**
 * The result of `format.parseMention`. Read `kind` to identify what was mentioned and `id` to get its decimal ID
 *
 * @category Builders and formatting
 */
export type Mention =
    | {
          /** This mention names a user, including the `<@!id>` spelling */
          readonly kind: "user"
          /** Mentioned user's decimal ID, without surrounding markup */
          readonly id: string
      }
    | {
          /** This mention names a role */
          readonly kind: "role"
          /** Mentioned role's decimal ID */
          readonly id: string
      }
    | {
          /** This mention names a channel */
          readonly kind: "channel"
          /** Mentioned channel's decimal ID */
          readonly id: string
      }

/**
 * Custom-emoji fields used by Fluxer's explicit `<:name:id>` or `<a:name:id>` markup
 *
 * @category Builders and formatting
 */
export interface CustomEmojiMarkup {
    /** ASCII letters, digits, underscores, or hyphens as accepted by Fluxer's message parser */
    readonly name: string
    /** Decimal Fluxer emoji ID */
    readonly id: string
    /** Selects `<a:...>` rather than `<:...>` */
    readonly animated?: boolean
}

/**
 * One parsed timestamp markup value. The `date` field has whole-second precision because Fluxer markup has no milliseconds
 *
 * @category Builders and formatting
 */
export interface TimestampMarkup {
    /** UTC instant represented by the markup */
    readonly date: Date
    /** Explicit style, or Fluxer's default short-date-time style when omitted in the markup */
    readonly style: TimestampStyle
}

/** The channel information needed to make a web link: Its `id` and, for a community channel, its `guildId`.
 * Omit `guildId` or pass `undefined` for a direct-message channel. Passing `guildId: null` is not the direct-message form
 *
 * @category Builders and formatting
 */
export interface ChannelLinkTarget {
    /** Decimal channel ID */
    readonly id: string
    /** Decimal community ID for a community channel. Omit or pass undefined for a direct-message channel */
    readonly guildId?: string | undefined
}

/**
 * Optional raw permission bitfield requested by a hosted bot-installation page
 *
 * @category Builders and formatting
 */
export interface InstallationLinkOptions {
    /** Unsigned 64-bit Fluxer permission bitfield. Omit it to leave the provider's requested permissions unspecified */
    readonly permissions?: bigint
}

/** A helper could not use its input.
 * Helpers such as `format.userMention` throw this for invalid input, because passing it is a programming mistake.
 * The try-prefixed helpers, such as `format.tryParseMention`, report the same error without throwing.
 * The default API returns it in a Result, while the native API fails with it in the Effect error channel.
 * Read `operation` and `reason` to identify the problem. The error does not store the rejected value
 *
 * @category Errors
 */
export class HelperError extends FluxerlyError {
    /** Fixed name that identifies this error type */
    readonly _tag = "HelperError"

    constructor(
        /** Helper that rejected the input */
        readonly operation:
            | "format.escapeMarkdown"
            | "format.codeBlock"
            | "format.inlineCode"
            | "format.duration"
            | "format.stripMentions"
            | "format.userMention"
            | "format.roleMention"
            | "format.channelMention"
            | "format.parseMention"
            | "format.timestamp"
            | "format.parseTimestamp"
            | "format.customEmoji"
            | "format.parseCustomEmoji"
            | "snowflakes.parse"
            | "snowflakes.createdAt"
            | "snowflakes.boundary"
            | "snowflakes.shardFor"
            | "permissionBits.has"
            | "permissionBits.from"
            | "permissionBits.hasAll"
            | "permissionBits.hasAny"
            | "permissionBits.missing"
            | "permissionBits.inspect"
            | "permissionBits.toDecimal"
            | "permissionBits.label"
            | "permissionBits.overwrite"
            | "permissionBits.patchOverwrite"
            | "permissionBits.refusedGrants"
            | "permissionBits.sameOverwrites"
            | "permissionBits.isEmptyOverwrite"
            | "permissionBits.overwriteSatisfies"
            | "colors.parse"
            | "colors.toHex"
            | "colors.toRgb"
            | "text.split"
            | "text.truncate"
            | "errors.isNotFound"
            | "links.channel"
            | "links.message"
            | "links.installation"
            | "embed.color"
            | "embed.timestamp"
            | "reactions.normalizeUnicode"
            | "voiceWaveform",
        /** Invalid input category, without retaining the rejected value */
        readonly reason:
            | "id"
            | "markup"
            | "time"
            | "permissionBits"
            | "link"
            | "color"
            | "text"
            | "limit"
            | "shardCount"
            | "resource"
            | "audio",
        /** Optional underlying failure retained as the error's cause */
        options?: { readonly cause?: unknown },
    ) {
        super(
            operationErrorMessage({
                subject: "Helper",
                operation,
                reason: "input",
                outcome: "notDispatched",
                inputExplanation: helperExplanation(operation, reason),
            }),
            {
                code: `helper.${reason}`,
                hint: helperHint(operation, reason),
                cause: options?.cause,
                details: operationDetails({ operation, reason }),
            },
        )
        this.name = this._tag
    }
}

const helperHintByOperation: Readonly<Partial<Record<`${HelperError["reason"]}:${HelperError["operation"]}`, string>>> =
    {
        "markup:format.parseMention":
            "Use format.tryParseMention for untrusted user text, or check that the text is a single user, role or channel mention",
        "markup:format.parseTimestamp":
            "Use format.tryParseTimestamp for untrusted user text, or check that the text is valid timestamp markup such as <t:1700000000:R>",
        "markup:format.parseCustomEmoji":
            "Use format.tryParseCustomEmoji for untrusted user text, or check that the text is custom emoji markup such as <:name:123>",
        "markup:format.timestamp":
            "Pass a style from TimestampStyles, such as TimestampStyles.RelativeTime, or omit style to use the default",
        "time:format.duration": "Pass a finite nonnegative duration in milliseconds, such as 1500 or 60_000",
        "time:format.parseTimestamp":
            "Use format.tryParseTimestamp for untrusted user text, because timestamp values outside the supported Date range cannot be converted",
        "time:snowflakes.boundary":
            "Pass a valid Date on or after 2015-01-01T00:00:00Z and within the Fluxer snowflake time range",
        "time:embed.timestamp": "Pass a valid Date or finite Unix epoch milliseconds within the Date range",
        "permissionBits:permissionBits.overwrite":
            'Pass { id, type, allow?, deny? } with a decimal ID, type set to "role" or "member", and optional bigint bitfields or Permissions name arrays',
        "permissionBits:permissionBits.patchOverwrite":
            "Pass undefined or an overwrite with bigint allow and deny, and put each permission name from Permissions in at most one of allow, deny or inherit",
        "permissionBits:permissionBits.refusedGrants":
            "Pass overwrites with bigint allow and deny and a bigint held-permissions bitfield, such as Permissions.ManageRoles",
        "permissionBits:permissionBits.sameOverwrites":
            "Pass arrays of overwrites with unique decimal IDs, type set to role or member, and bigint allow and deny",
        "permissionBits:permissionBits.isEmptyOverwrite":
            "Pass an overwrite object with unsigned 64-bit bigint allow and deny fields",
        "permissionBits:permissionBits.overwriteSatisfies":
            "Pass undefined or an overwrite with bigint allow and deny as current, and an overwrite with bigint allow and deny as required",
        "permissionBits:permissionBits.label": 'Pass a key of Permissions, such as "ManageMessages" or "SendMessages"',
        "link:links.installation":
            "Omit options, or pass { permissions } with an unsigned 64-bit bigint bitfield from Permissions",
        "link:links.message":
            "Pass the message and the matching channel it belongs to, with a decimal guildId for community channels and no guildId for direct messages",
        "color:colors.parse":
            'Pass an integer from 0 through 16,777,215, a 6-digit hex string such as "#ff8800", or an [r, g, b] array of 0 through 255 integers',
        "color:embed.color":
            'Pass an integer from 0 through 16,777,215, a 6-digit hex string such as "#ff8800", or an [r, g, b] array of 0 through 255 integers',
        "text:format.codeBlock":
            "Pass a string for the code block body, and an optional language string containing no backticks or line breaks",
        "limit:voiceWaveform": "Omit options, or pass { maxPoints } with an integer from 1 through 256",
        "limit:text.truncate":
            "Pass { maxLength } with a positive safe integer, and keep any suffix at most maxLength code units long",
    }

const defaultHelperHint: Readonly<Record<HelperError["reason"], string>> = {
    id: 'Keep Fluxer IDs as decimal strings, such as "123456789012345678", rather than converting them to numbers',
    markup: "Pass an object with a valid emoji name, a decimal string id and an optional boolean animated",
    time: "Pass a valid Date on or after 1970-01-01T00:00:00Z",
    permissionBits:
        "Use Permissions flags such as Permissions.SendMessages, permissionBits.from([...]), or a bigint bitfield",
    link: "Pass a channel object with a decimal id, including guildId for community channels and omitting guildId for direct messages",
    color: "Convert hex strings or RGB tuples with colors.parse first, or pass an integer from 0 through 16,777,215",
    text: "Pass a string value, converting numbers or other values explicitly before calling this helper",
    limit: "Pass { maxLength } with a positive safe integer, at least 2 when the text contains emoji or other surrogate pairs. With keepCodeBlocks: true, use a larger value, such as MessageLimits.content",
    shardCount: "Pass the positive integer total shard count, from 1 through 16,384",
    resource:
        "Pass one of the NotFoundResource strings, namely application, ban, channel, emoji, forumTag, guild, invite, member, message, role, soundboardSound, stageInstance, sticker, threadMember, user or webhook",
    audio: "Pass a Float32Array or number array of finite audio samples and a positive finite sampleRate in hertz, such as 48000",
}

/** Suggested next step for a HelperError, without including the rejected value */
function helperHint(operation: HelperError["operation"], reason: HelperError["reason"]): string {
    return helperHintByOperation[`${reason}:${operation}`] ?? defaultHelperHint[reason]
}

const helperExplanationByOperation: Readonly<
    Partial<Record<`${HelperError["reason"]}:${HelperError["operation"]}`, string>>
> = {
    "markup:format.parseMention": "Text must be a user, role, or channel mention such as <@123>",
    "markup:format.parseTimestamp": "Text must be timestamp markup such as <t:1700000000:R>",
    "markup:format.parseCustomEmoji": "Text must be custom emoji markup such as <:name:123>",
    "markup:format.timestamp": "Timestamp style must be one of the TimestampStyles values",
    "time:format.duration": "Duration must be a finite nonnegative number of milliseconds",
    "time:format.parseTimestamp": "Timestamp markup must hold a time after the Unix epoch that a Date can represent",
    "time:snowflakes.boundary":
        "The Date must be valid, from 2015-01-01T00:00:00Z (the Fluxer ID epoch) through the largest ID time",
    "time:embed.timestamp": "Timestamp must be a valid Date, or Unix epoch milliseconds within the Date range",
    "time:format.timestamp": "The Date must be valid and after the Unix epoch",
    "permissionBits:permissionBits.overwrite":
        "The overwrite input must be an object with a decimal ID, type of role or member, and optional allow and deny as bigints from 0 through 18,446,744,073,709,551,615 or arrays of Permissions keys",
    "permissionBits:permissionBits.patchOverwrite":
        "The current overwrite must be undefined or hold allow and deny as bigints from 0 through 18,446,744,073,709,551,615, and the change may hold only allow, deny and inherit lists of Permissions keys, with each permission in at most one list",
    "permissionBits:permissionBits.refusedGrants":
        "The current and next overwrites must each be undefined or hold allow and deny as bigints from 0 through 18,446,744,073,709,551,615, and the held permissions must be a bigint in that range",
    "permissionBits:permissionBits.sameOverwrites":
        "Each list must be an array of overwrites, each with a decimal ID that appears once in the list, a type of role or member, and allow and deny as bigints from 0 through 18,446,744,073,709,551,615",
    "permissionBits:permissionBits.isEmptyOverwrite":
        "The overwrite must be an object with allow and deny as bigints from 0 through 18,446,744,073,709,551,615",
    "permissionBits:permissionBits.overwriteSatisfies":
        "The current overwrite must be undefined or hold allow and deny as bigints from 0 through 18,446,744,073,709,551,615, and the required overwrite must hold allow and deny in that range",
    "link:links.installation": "Installation link options must be an object that may contain only permissions",
    "link:links.message":
        "The message must have a decimal id and belong to the given channel, and the channel must have a decimal id and, for a community channel, a decimal guildId",
    "color:colors.parse":
        "Colors must be integers from 0 through 16,777,215, 6-digit hex strings such as #ff8800, or [red, green, blue] arrays of integers from 0 through 255",
    "color:embed.color":
        "Colors must be integers from 0 through 16,777,215, 6-digit hex strings such as #ff8800, or [red, green, blue] arrays of integers from 0 through 255",
    "text:format.codeBlock":
        "Code block text must be a string, and any language tag must be a string without backticks or line breaks",
    "limit:voiceWaveform": "Waveform options must be an object with only maxPoints, an integer from 1 through 256",
    "limit:text.truncate":
        "Truncate options must be an object with only maxLength, a positive safe integer, and an optional suffix, a well-formed string of at most maxLength units",
}

const defaultHelperExplanation: Readonly<Record<HelperError["reason"], string>> = {
    id: "IDs must be decimal strings from 0 through 9,223,372,036,854,775,807, because JavaScript numbers cannot hold Fluxer IDs exactly",
    markup: "Custom emoji must have a name of letters, digits, underscores, or hyphens, a decimal id, and an optional boolean animated",
    time: "The Date must be valid",
    permissionBits:
        "Permission bits must be a bigint from 0 through 18,446,744,073,709,551,615, and permission names must be keys of Permissions",
    link: "The channel must be an object with a decimal id and, for a community channel, a decimal guildId",
    color: "Colors must be integers from 0 through 16,777,215",
    text: "Text must be a string",
    limit: "Split options must be an object with only maxLength, a positive safe integer of at least 2 when the text contains surrogate pairs, and an optional boolean keepCodeBlocks, which needs a maxLength with room for the closed and reopened fences and some code",
    shardCount: "The total shard count must be an integer from 1 through 16,384",
    resource: 'The resource must be one of the NotFoundResource names, such as "channel" or "message"',
    audio: "Samples must be an array, typed array or other array-like object of finite numbers, and the sample rate a positive finite number of hertz",
}

/** What the helper accepts, for the HelperError message. It never includes the rejected value */
function helperExplanation(operation: HelperError["operation"], reason: HelperError["reason"]): string {
    return helperExplanationByOperation[`${reason}:${operation}`] ?? defaultHelperExplanation[reason]
}

/**
 * A key of Permissions, such as `"ManageMessages"`, accepted by the named permissionBits helpers
 *
 * @category Roles and permissions
 */
export type PermissionName = keyof typeof Permissions

/** Known permission names and any unnamed bits found by permissionBits.inspect.
 * This object and its names array are frozen. They do not decide what a user may do
 *
 * @category Roles and permissions
 */
export interface PermissionBitInspection {
    /** Present known names in Permissions declaration order, not sorted by display label */
    readonly names: readonly PermissionName[]
    /** Present bits without a known name, preserved exactly rather than discarded */
    readonly unknownBits: bigint
}

/**
 * Permission flags for permissionBits.overwrite, accepted either as an unsigned 64-bit bigint mask or a list of
 * Permissions keys
 *
 * @category Roles and permissions
 */
export type PermissionOverwriteBits = bigint | readonly PermissionName[]

/**
 * Input for permissionBits.overwrite to construct a frozen PermissionOverwrite for one role or member.
 * Omitted allow and deny default to 0n
 *
 * @category Roles and permissions
 */
export interface PermissionOverwriteInput {
    /** Decimal role or member ID */
    readonly id: string
    /** Whether id identifies a role or a community member */
    readonly type: PermissionOverwrite["type"]
    /** Permissions explicitly granted, as an unsigned 64-bit bigint mask or list of Permissions keys. Defaults to 0n */
    readonly allow?: PermissionOverwriteBits | undefined
    /** Permissions explicitly denied, as an unsigned 64-bit bigint mask or list of Permissions keys. Defaults to 0n */
    readonly deny?: PermissionOverwriteBits | undefined
}

/**
 * Changes for permissionBits.patchOverwrite: Which permissions to allow, deny or return to inheritance.
 * Every list is optional, and a permission may appear in at most one of them
 *
 * @category Roles and permissions
 */
export interface OverwritePatch {
    /** Permissions to allow, which also stops denying them */
    readonly allow?: readonly PermissionName[]
    /** Permissions to deny, which also stops allowing them */
    readonly deny?: readonly PermissionName[]
    /** Permissions to neither allow nor deny, so the role's or member's other permissions decide */
    readonly inherit?: readonly PermissionName[]
}

const permissionNames = /* @__PURE__ */ Object.freeze(/* @__PURE__ */ Object.keys(Permissions) as PermissionName[])
const knownPermissionBits = /* @__PURE__ */ (() => Object.values(Permissions).reduce((bits, flag) => bits | flag, 0n))()

function validPermissionBits(bits: unknown): bits is bigint {
    return typeof bits === "bigint" && bits >= 0n && bits <= largestPermissionBits
}

function namedPermissions(
    names: readonly PermissionName[],
    operation: HelperError["operation"],
): PureResult<bigint, HelperError> {
    if (!Array.isArray(names)) return pureErr(helperError(operation, "permissionBits"))
    let bits = 0n
    for (const name of names) {
        if (typeof name !== "string" || !Object.hasOwn(Permissions, name))
            return pureErr(helperError(operation, "permissionBits"))
        bits |= Permissions[name as PermissionName]
    }
    return pureOk(bits)
}

const overwriteKeys = ["id", "type", "allow", "deny"] as const
const patchKeys = ["allow", "deny", "inherit"] as const

function overwriteMask(value: unknown, operation: HelperError["operation"]): PureResult<bigint, HelperError> {
    if (value === undefined) return pureOk(0n)
    if (typeof value === "bigint")
        return validPermissionBits(value) ? pureOk(value) : pureErr(helperError(operation, "permissionBits"))
    return namedPermissions(value as readonly PermissionName[], operation)
}

function buildOverwrite(value: unknown): PureResult<PermissionOverwrite, HelperError> {
    const operation = "permissionBits.overwrite"
    if (typeof value !== "object" || value === null || Array.isArray(value))
        return pureErr(helperError(operation, "permissionBits"))
    if (Object.keys(value).some((key) => !overwriteKeys.includes(key as (typeof overwriteKeys)[number])))
        return pureErr(helperError(operation, "permissionBits"))
    // Read each caller field once, so the validated fields are the ones returned
    const { id: rawId, type, allow: rawAllow, deny: rawDeny } = value as Record<string, unknown>
    const id = inputId(rawId)
    if (id === undefined) return pureErr(helperError(operation, "id"))
    if (type !== "role" && type !== "member") return pureErr(helperError(operation, "permissionBits"))
    const allow = overwriteMask(rawAllow, operation)
    if (!allow.ok) return allow
    const deny = overwriteMask(rawDeny, operation)
    if (!deny.ok) return deny
    return pureOk(Object.freeze({ id, type, allow: allow.value, deny: deny.value }))
}

function patchedOverwrite(
    current: Pick<PermissionOverwrite, "allow" | "deny"> | undefined,
    change: OverwritePatch,
): PureResult<Readonly<Pick<PermissionOverwrite, "allow" | "deny">>, HelperError> {
    const operation = "permissionBits.patchOverwrite"
    if (typeof change !== "object" || change === null || Array.isArray(change))
        return pureErr(helperError(operation, "permissionBits"))
    if (Object.keys(change).some((key) => !patchKeys.includes(key as (typeof patchKeys)[number])))
        return pureErr(helperError(operation, "permissionBits"))
    // Read each caller field once, so the validated lists are the ones applied
    const lists = [change.allow, change.deny, change.inherit]
    const [allowed, denied, inherited] = lists.map((names) =>
        names === undefined ? pureOk(0n) : namedPermissions(names, operation),
    )
    if (!allowed!.ok) return allowed!
    if (!denied!.ok) return denied!
    if (!inherited!.ok) return inherited!
    const [allow, deny, inherit] = [allowed!.value, denied!.value, inherited!.value]
    if ((allow & deny) !== 0n || (allow & inherit) !== 0n || (deny & inherit) !== 0n)
        return pureErr(helperError(operation, "permissionBits"))
    if (current !== undefined && (typeof current !== "object" || current === null))
        return pureErr(helperError(operation, "permissionBits"))
    const before = current === undefined ? { allow: 0n, deny: 0n } : { allow: current.allow, deny: current.deny }
    if (!validPermissionBits(before.allow) || !validPermissionBits(before.deny))
        return pureErr(helperError(operation, "permissionBits"))
    return pureOk(
        Object.freeze({
            allow: (before.allow | allow) & ~(deny | inherit),
            deny: (before.deny | deny) & ~(allow | inherit),
        }),
    )
}

type OverwriteBits = Pick<PermissionOverwrite, "allow" | "deny">

/** The allow and deny bits of an overwrite as read, nothing for undefined, or null when the value is not an overwrite */
function overwriteBits(value: unknown): OverwriteBits | null {
    if (value === undefined) return { allow: 0n, deny: 0n }
    if (typeof value !== "object" || value === null) return null
    // Read each caller field once, so the validated bits are the ones used
    const { allow, deny } = value as { readonly allow?: unknown; readonly deny?: unknown }
    return validPermissionBits(allow) && validPermissionBits(deny) ? { allow, deny } : null
}

function refusedGrantBits(current: unknown, next: unknown, held: unknown): PureResult<bigint, HelperError> {
    const operation = "permissionBits.refusedGrants"
    const before = overwriteBits(current)
    const after = overwriteBits(next)
    if (before === null || after === null || !validPermissionBits(held))
        return pureErr(helperError(operation, "permissionBits"))
    if ((held & Permissions.Administrator) === Permissions.Administrator) return pureOk(0n)
    // Fluxer's overwriteGrantedBits: Bits the change newly allows, and bits it stops denying
    const granted = (after.allow & ~before.allow) | (before.deny & ~after.deny)
    return pureOk(granted & ~held)
}

/** The overwrites of a list by target ID, or null when the list is invalid or names a target twice */
function overwritesById(value: unknown): ReadonlyMap<string, PermissionOverwrite> | null {
    if (!Array.isArray(value)) return null
    const byId = new Map<string, PermissionOverwrite>()
    for (const entry of value as unknown[]) {
        if (typeof entry !== "object" || entry === null) return null
        // Read each caller field once, so the validated overwrite is the one compared
        const { id: rawId, type, allow, deny } = entry as Partial<Record<keyof PermissionOverwrite, unknown>>
        const id = inputId(rawId)
        if (
            id === undefined ||
            (type !== "role" && type !== "member") ||
            !validPermissionBits(allow) ||
            !validPermissionBits(deny) ||
            byId.has(id)
        )
            return null
        byId.set(id, { id, type, allow, deny })
    }
    return byId
}

function sameOverwriteLists(first: unknown, second: unknown): PureResult<boolean, HelperError> {
    const a = overwritesById(first)
    const b = overwritesById(second)
    if (a === null || b === null) return pureErr(helperError("permissionBits.sameOverwrites", "permissionBits"))
    if (a.size !== b.size) return pureOk(false)
    for (const [id, left] of a) {
        const right = b.get(id)
        if (right === undefined || right.type !== left.type || right.allow !== left.allow || right.deny !== left.deny)
            return pureOk(false)
    }
    return pureOk(true)
}

const timestampStyleValues = /* @__PURE__ */ new Set<string>(/* @__PURE__ */ Object.values(TimestampStyles))

function helperError(operation: HelperError["operation"], reason: HelperError["reason"]): HelperError {
    return new HelperError(operation, reason)
}

function snowflake(value: unknown, operation: HelperError["operation"]): PureResult<bigint, HelperError> {
    const id = inputId(value)
    return id === undefined ? pureErr(helperError(operation, "id")) : pureOk(BigInt(id))
}

function markupId(value: unknown, operation: HelperError["operation"]): PureResult<string, HelperError> {
    const id = inputId(value)
    return id === undefined ? pureErr(helperError(operation, "id")) : pureOk(id)
}

function timestampDate(value: unknown, operation: HelperError["operation"]): PureResult<Date, HelperError> {
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) return pureErr(helperError(operation, "time"))
    return pureOk(value)
}

function timestampStyle(value: unknown, operation: HelperError["operation"]): PureResult<TimestampStyle, HelperError> {
    return typeof value === "string" && timestampStyleValues.has(value)
        ? pureOk(value as TimestampStyle)
        : pureErr(helperError(operation, "markup"))
}

function customEmoji(value: unknown, operation: HelperError["operation"]): PureResult<CustomEmojiMarkup, HelperError> {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        return pureErr(helperError(operation, "markup"))
    const input = value as Record<string, unknown>
    if (typeof input.name !== "string" || !/^[A-Za-z0-9_-]+$/u.test(input.name))
        return pureErr(helperError(operation, "markup"))
    const id = inputId(input.id)
    if (id === undefined) return pureErr(helperError(operation, "id"))
    if (input.animated !== undefined && typeof input.animated !== "boolean")
        return pureErr(helperError(operation, "markup"))
    return pureOk(Object.freeze({ name: input.name, id, ...(input.animated === true ? { animated: true } : {}) }))
}

function channelLink(
    value: unknown,
    operation: "links.channel" | "links.message",
): PureResult<{ readonly id: string; readonly guildId: string | null }, HelperError> {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        return pureErr(helperError(operation, "link"))
    const input = value as Record<string, unknown>
    const id = inputId(input.id)
    if (id === undefined) return pureErr(helperError(operation, "id"))
    if (!("guildId" in input) || input.guildId === undefined) return pureOk({ id, guildId: null })
    const guildId = inputId(input.guildId)
    return guildId === undefined ? pureErr(helperError(operation, "link")) : pureOk({ id, guildId })
}

function installationPermissions(value: unknown): PureResult<string | undefined, HelperError> {
    if (value === undefined) return pureOk(undefined)
    if (typeof value !== "object" || value === null || Array.isArray(value))
        return pureErr(helperError("links.installation", "link"))
    const input = value as Record<string, unknown>
    if (Object.keys(input).some((key) => key !== "permissions"))
        return pureErr(helperError("links.installation", "link"))
    if (input.permissions === undefined) return pureOk(undefined)
    if (typeof input.permissions !== "bigint") return pureErr(helperError("links.installation", "permissionBits"))
    return validPermissionBits(input.permissions)
        ? pureOk(input.permissions.toString())
        : pureErr(helperError("links.installation", "permissionBits"))
}

/**
 * Return a successful helper value, or throw the helper's expected error for invalid input.
 * Plain public helpers use this over their PureResult-returning cores, so both keep identical validation
 *
 * @internal
 */
export function valueOrThrow<A, E>(result: PureResult<A, E>): A {
    if (!result.ok) throw result.error
    return result.value
}

/** Longest run of consecutive backticks inside text */
function longestBacktickRun(value: string): number {
    let maxRun = 0
    let run = 0
    for (let index = 0; index < value.length; index++) {
        if (value[index] === "`") {
            run++
            if (run > maxRun) maxRun = run
        } else run = 0
    }
    return maxRun
}

/** Characters Fluxer removes from a message before it reads the Markdown, which can bring two backticks together */
const removedByFluxer = /[\f\u202e]/g

function formatCodeBlock(value: string, language?: string): string {
    if (typeof value !== "string") throw helperError("format.codeBlock", "text")
    if (language !== undefined && (typeof language !== "string" || /[\r\n`]/u.test(language)))
        throw helperError("format.codeBlock", "text")
    const fence = "`".repeat(Math.max(3, longestBacktickRun(value.replace(removedByFluxer, "")) + 1))
    const info = language ?? ""
    if (value.length === 0) return `${fence}${info}\n${fence}`
    // Fluxer looks for the closing fence only so far, and shows a longer block as plain text with working mentions
    const lines = value.split("\n")
    const blocks: string[] = []
    for (let start = 0; start < lines.length; start += codeBlockLines)
        blocks.push(`${fence}${info}\n${lines.slice(start, start + codeBlockLines).join("\n")}\n${fence}`)
    return blocks.join("\n")
}

/**
 * Fluxer ends a span at the first run of at least as many backticks, treats three or more as a block, shows spaces next to
 * the backticks, and never reads a span across lines (parse_code_block, code_span_end, classify_formatting and
 * unescape_inline_code in fluxer_common/js/fluxer-markdown-parser/rust/src/{block,scan,inline}.rs at dceea4e2). Escaping
 * every backtick therefore shows any text exactly, with one or two backticks around it
 */
function formatInlineCode(value: string): string {
    if (typeof value !== "string") throw helperError("format.inlineCode", "text")
    const text = value.replace(removedByFluxer, "").replace(/\r\n|[\r\n]/g, " ")
    return codeSpanParts(text).map(formatCodeSpan).join(" ")
}

function formatCodeSpan(text: string): string {
    // Fluxer has no code without a visible character. Escaped backticks look the same and cannot pair with later ones
    if (!hasVisibleText(text)) return `\\\`${text}\\\``
    if (longestBacktickRun(text) === 1 && !/^`|`$/.test(text)) return `\`\`${escapeBackticks(text, "")}\`\``
    // A backslash would escape a single closing backtick, but not two
    const fence = text.endsWith("\\") ? "``" : "`"
    return `${fence}${escapeBackticks(text, "\\")}${fence}`
}

/** Fluxer keeps half of the backslashes directly before a backtick, rounded down */
function escapeBackticks(text: string, extra: string): string {
    return text.replace(/\\+`?|`/g, (run) => (run.endsWith("`") ? `${run.slice(0, -1).repeat(2)}${extra}\`` : run))
}

/** Cut text that is longer than Fluxer reads as one code span. An escaped backtick or backslash can take two bytes */
function codeSpanParts(text: string): readonly string[] {
    if (text.length * 3 < codeSpanBytes) return [text]
    const parts: string[] = []
    let part = ""
    let bytes = 4
    for (const character of text) {
        const point = character.codePointAt(0)!
        const size =
            character === "`" || character === "\\" ? 2 : point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4
        if (bytes + size > codeSpanBytes) {
            parts.push(part)
            part = ""
            bytes = 4
        }
        part += character
        bytes += size
    }
    return [...parts, part]
}

function formatDurationMs(milliseconds: number): string {
    if (typeof milliseconds !== "number" || !Number.isFinite(milliseconds) || milliseconds < 0)
        throw helperError("format.duration", "time")
    const roundedMs = Math.round(milliseconds)
    if (roundedMs < 1_000) return `${roundedMs}ms`
    const tenths = Math.round(milliseconds / 100)
    if (tenths < 600) return tenths % 10 === 0 ? `${tenths / 10}s` : `${(tenths / 10).toFixed(1)}s`
    const totalSeconds = Math.round(milliseconds / 1_000)
    const days = Math.floor(totalSeconds / 86_400)
    const hours = Math.floor((totalSeconds % 86_400) / 3_600)
    const minutes = Math.floor((totalSeconds % 3_600) / 60)
    const seconds = totalSeconds % 60
    const parts: string[] = []
    if (days > 0) parts.push(`${days}d`)
    if (hours > 0) parts.push(`${hours}h`)
    if (minutes > 0) parts.push(`${minutes}m`)
    if (seconds > 0) parts.push(`${seconds}s`)
    return parts.join(" ")
}

function stripMentionsText(value: string): string {
    if (typeof value !== "string") throw helperError("format.stripMentions", "text")
    // Characters that Fluxer removes on receipt would otherwise bring the halves of a mention together
    let current = value.replace(removedByFluxer, "")
    let next = current.replace(mentionTokenPattern, "")
    while (next !== current) {
        current = next
        next = current.replace(mentionTokenPattern, "")
    }
    return current
}

function userMention(id: string): PureResult<string, HelperError> {
    const resolved = markupId(id, "format.userMention")
    return resolved.ok ? pureOk(`<@${resolved.value}>`) : resolved
}

function roleMention(id: string): PureResult<string, HelperError> {
    const resolved = markupId(id, "format.roleMention")
    return resolved.ok ? pureOk(`<@&${resolved.value}>`) : resolved
}

function channelMention(id: string): PureResult<string, HelperError> {
    const resolved = markupId(id, "format.channelMention")
    return resolved.ok ? pureOk(`<#${resolved.value}>`) : resolved
}

function parseMention(value: string): PureResult<Mention, HelperError> {
    if (typeof value !== "string") return pureErr(helperError("format.parseMention", "markup"))
    const user = /^<@!?([0-9]+)>$/u.exec(value)
    const role = /^<@&([0-9]+)>$/u.exec(value)
    const channel = /^<#([0-9]+)>$/u.exec(value)
    // The captured digits come from markup text, so only the range and leading zeros are checked
    if (user && inputId(user[1]) !== undefined) return pureOk(Object.freeze({ kind: "user" as const, id: user[1]! }))
    if (role && inputId(role[1]) !== undefined) return pureOk(Object.freeze({ kind: "role" as const, id: role[1]! }))
    if (channel && inputId(channel[1]) !== undefined)
        return pureOk(Object.freeze({ kind: "channel" as const, id: channel[1]! }))
    return pureErr(helperError("format.parseMention", "markup"))
}

function timestamp(
    value: Date,
    style: TimestampStyle = TimestampStyles.ShortDateTime,
): PureResult<string, HelperError> {
    const date = timestampDate(value, "format.timestamp")
    if (!date.ok) return date
    const resolvedStyle = timestampStyle(style, "format.timestamp")
    if (!resolvedStyle.ok) return resolvedStyle
    const seconds = Math.floor(date.value.getTime() / 1_000)
    if (seconds <= 0 || seconds > largestTimestampSeconds) return pureErr(helperError("format.timestamp", "time"))
    return pureOk(`<t:${seconds}:${resolvedStyle.value}>`)
}

function parseTimestamp(value: string): PureResult<TimestampMarkup, HelperError> {
    if (typeof value !== "string") return pureErr(helperError("format.parseTimestamp", "markup"))
    const match = /^<t:([0-9]+)(?::([tTdDfFsSR]))?>$/u.exec(value)
    if (!match) return pureErr(helperError("format.parseTimestamp", "markup"))
    const seconds = Number(match[1])
    if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > largestTimestampSeconds)
        return pureErr(helperError("format.parseTimestamp", "time"))
    const style = (match[2] ?? TimestampStyles.ShortDateTime) as TimestampStyle
    return pureOk(Object.freeze({ date: new Date(seconds * 1_000), style }))
}

function customEmojiMarkup(input: CustomEmojiMarkup): PureResult<string, HelperError> {
    const resolved = customEmoji(input, "format.customEmoji")
    return resolved.ok
        ? pureOk(`<${resolved.value.animated === true ? "a" : ""}:${resolved.value.name}:${resolved.value.id}>`)
        : resolved
}

function parseCustomEmoji(value: string): PureResult<CustomEmojiMarkup, HelperError> {
    if (typeof value !== "string") return pureErr(helperError("format.parseCustomEmoji", "markup"))
    const match = /^<(a?):([A-Za-z0-9_-]+):([0-9]+)>$/u.exec(value)
    if (!match) return pureErr(helperError("format.parseCustomEmoji", "markup"))
    return customEmoji(
        { name: match[2]!, id: match[3]!, ...(match[1] === "a" ? { animated: true } : {}) },
        "format.parseCustomEmoji",
    )
}

/**
 * Pure zero-dependency format helpers whose try-prefixed parsers return PureResult
 *
 * @internal
 */
export type PureFormatHelpers = Readonly<{
    escapeMarkdown(value: string): string
    codeBlock(value: string, language?: string): string
    inlineCode(value: string): string
    duration(ms: number): string
    stripMentions(value: string): string
    userMention(id: string): string
    roleMention(id: string): string
    channelMention(id: string): string
    parseMention(value: string): Mention
    tryParseMention(value: string): PureResult<Mention, HelperError>
    timestamp(value: Date, style?: TimestampStyle): string
    parseTimestamp(value: string): TimestampMarkup
    tryParseTimestamp(value: string): PureResult<TimestampMarkup, HelperError>
    customEmoji(input: CustomEmojiMarkup): string
    parseCustomEmoji(value: string): CustomEmojiMarkup
    tryParseCustomEmoji(value: string): PureResult<CustomEmojiMarkup, HelperError>
}>

/**
 * Pure zero-dependency format helper core shared by the default and native API surfaces
 *
 * @internal
 */
export const format: PureFormatHelpers = /* @__PURE__ */ Object.freeze({
    escapeMarkdown(value: string): string {
        if (typeof value !== "string") throw helperError("format.escapeMarkdown", "text")
        return value.replace(markdownEscapable, "\\$&")
    },
    codeBlock: formatCodeBlock,
    inlineCode: formatInlineCode,
    duration: formatDurationMs,
    stripMentions: stripMentionsText,
    userMention: (id: string): string => valueOrThrow(userMention(id)),
    roleMention: (id: string): string => valueOrThrow(roleMention(id)),
    channelMention: (id: string): string => valueOrThrow(channelMention(id)),
    parseMention: (value: string): Mention => valueOrThrow(parseMention(value)),
    tryParseMention: parseMention,
    timestamp: (value: Date, style?: TimestampStyle): string => valueOrThrow(timestamp(value, style)),
    parseTimestamp: (value: string): TimestampMarkup => valueOrThrow(parseTimestamp(value)),
    tryParseTimestamp: parseTimestamp,
    customEmoji: (input: CustomEmojiMarkup): string => valueOrThrow(customEmojiMarkup(input)),
    parseCustomEmoji: (value: string): CustomEmojiMarkup => valueOrThrow(parseCustomEmoji(value)),
    tryParseCustomEmoji: parseCustomEmoji,
})

/**
 * Pure zero-dependency snowflake helpers whose try-prefixed parsers return PureResult
 *
 * @internal
 */
export type PureSnowflakeHelpers = Readonly<{
    isValid(value: unknown): value is string
    parse(value: string): bigint
    tryParse(value: string): PureResult<bigint, HelperError>
    createdAt(value: string): Date
    tryCreatedAt(value: string): PureResult<Date, HelperError>
    boundary(value: Date): string
    shardFor(guildId: string, totalShards: number): number
}>

function parseSnowflake(value: string): PureResult<bigint, HelperError> {
    return snowflake(value, "snowflakes.parse")
}

function snowflakeCreatedAt(value: string): PureResult<Date, HelperError> {
    const id = snowflake(value, "snowflakes.createdAt")
    return id.ok ? pureOk(new Date(Number((id.value >> snowflakeTimestampShift) + snowflakeEpochMs))) : id
}

function snowflakeBoundary(value: Date): PureResult<string, HelperError> {
    const date = timestampDate(value, "snowflakes.boundary")
    if (!date.ok) return date
    const unixMs = BigInt(date.value.getTime())
    if (unixMs < snowflakeEpochMs) return pureErr(helperError("snowflakes.boundary", "time"))
    const boundary = (unixMs - snowflakeEpochMs) << snowflakeTimestampShift
    return boundary <= largestSnowflake
        ? pureOk(boundary.toString())
        : pureErr(helperError("snowflakes.boundary", "time"))
}

/**
 * Pure zero-dependency snowflake helper core shared by the default and native API surfaces
 *
 * @internal
 */
export const snowflakes: PureSnowflakeHelpers = /* @__PURE__ */ Object.freeze({
    isValid(value: unknown): value is string {
        return inputId(value) !== undefined
    },
    parse: (value: string): bigint => valueOrThrow(parseSnowflake(value)),
    tryParse: parseSnowflake,
    createdAt: (value: string): Date => valueOrThrow(snowflakeCreatedAt(value)),
    tryCreatedAt: snowflakeCreatedAt,
    boundary: (value: Date): string => valueOrThrow(snowflakeBoundary(value)),
    shardFor: (guildId: string, totalShards: number): number => {
        const id = valueOrThrow(snowflake(guildId, "snowflakes.shardFor"))
        if (
            typeof totalShards !== "number" ||
            !Number.isSafeInteger(totalShards) ||
            totalShards < 1 ||
            totalShards > maximumShardCount
        )
            throw helperError("snowflakes.shardFor", "shardCount")
        return Number((id >> snowflakeTimestampShift) % BigInt(totalShards))
    },
})

/**
 * Methods of the display helper, which chooses a display name from supplied user or member data
 *
 * @category Builders and formatting
 */
export type DisplayHelpers = Readonly<{
    /** Return the member's nickname, otherwise the user's displayName, otherwise username.
     * Only null or undefined trigger a fallback. Supply a member for the same user, this helper does not check identity or fetch data
     */
    name(
        user: Pick<User, "username"> & { readonly displayName?: string | null },
        member?: Pick<GuildMember, "nickname">,
    ): string
}>

/**
 * Choose a name to show from user and optional community member information already held by the application
 *
 * @category Builders and formatting
 */
export const display: DisplayHelpers = /* @__PURE__ */ Object.freeze({
    name(
        user: Pick<User, "username"> & { readonly displayName?: string | null },
        member?: Pick<GuildMember, "nickname">,
    ): string {
        return member?.nickname ?? user.displayName ?? user.username
    },
})

/**
 * Methods of the permissionBits helper, which builds and inspects raw bigint permission flags.
 * Each method returns a plain value and throws HelperError for invalid input
 *
 * @category Roles and permissions
 */
export type PermissionBitHelpers = Readonly<{
    /**
     * Combine names such as `["ManageMessages", "ManageRoles"]` into one bigint permission set for role or overwrite inputs.
     * An empty array gives 0n, and duplicates have no extra effect.
     * Administrator remains one flag rather than expanding to all permissions.
     * Throws HelperError for an unknown name
     */
    from(names: readonly PermissionName[]): bigint
    /**
     * Return whether bits contains one named permission.
     * Throws HelperError for bits outside the unsigned 64-bit bigint range or an unknown permission name.
     * This does not calculate inherited permissions or authorize an action
     */
    has(bits: bigint, permission: PermissionName): boolean
    /**
     * Return true if bits contains every requested permission, including true for an empty names array.
     * Every name is validated even if a permission is missing, and unknown bits are unchanged.
     * Throws HelperError for invalid bits or unknown names
     */
    hasAll(bits: bigint, names: readonly PermissionName[]): boolean
    /**
     * Return true if bits contains at least one requested permission, or false for an empty names array.
     * Every name is validated even after finding a match.
     * Throws HelperError for invalid bits or unknown names
     */
    hasAny(bits: bigint, names: readonly PermissionName[]): boolean
    /**
     * List requested permissions absent from bits, in the order first requested and without duplicates.
     * Returns a frozen array, empty if nothing is missing, and input arrays are not changed.
     * Throws HelperError for invalid bits or unknown names
     */
    missing(bits: bigint, names: readonly PermissionName[]): readonly PermissionName[]
    /**
     * Return a frozen object listing present known names and any remaining flags as unknownBits.
     * Names follow Permissions declaration order.
     * Unknown flags are preserved, and Administrator does not add other names.
     * Throws HelperError for bits outside the unsigned 64-bit range
     */
    inspect(bits: bigint): PermissionBitInspection
    /**
     * Convert unsigned 64-bit bigint permission bits to the decimal string used in Fluxer JSON requests and URLs.
     * Throws HelperError for values outside that range
     */
    toDecimal(bits: bigint): string
    /**
     * Return the English label that Fluxer's own app shows for a permission, such as "Manage community" for ManageGuild
     * and "Time out members" for ModerateMembers.
     * Use it to show a permission to people, because the identifier is not a readable name. The labels are fixed English text
     * and are not translated.
     * They are Fluxer's community-scope titles. Inside a channel's permission screen, Fluxer titles ManageChannels
     * "Manage channel" and ManageRoles "Manage permissions", and every other title is the same there.
     * Throws HelperError for an unknown permission name
     */
    label(name: PermissionName): string
    /**
     * Build a frozen PermissionOverwrite for one role or member, accepting either bigint masks or Permissions name arrays
     * for allow and deny and defaulting omitted masks to 0n.
     * Trims surrounding whitespace from id, as Fluxer trims IDs.
     * Throws HelperError when input is not a plain object, contains unsupported keys, has an invalid decimal ID or
     * overwrite type, or has invalid permission bits or unknown permission names.
     * This builds an overwrite value locally without checking whether Fluxer will accept those grants
     *
     * @example
     * ```ts
     * import { permissionBits, Permissions } from "@neontechspace/fluxerly"
     * export const readOnly = permissionBits.overwrite({
     *     id: "20",
     *     type: "role",
     *     allow: Permissions.ViewChannel,
     *     deny: ["SendMessages", "AddReactions"],
     * })
     * ```
     */
    overwrite(input: PermissionOverwriteInput): PermissionOverwrite
    /**
     * Change some permissions of a channel overwrite's allow and deny bits and keep the rest, for channels.setPermissionOverwrite,
     * which replaces both bit sets.
     * `current` is the overwrite as read, or undefined when there is none, which counts as nothing allowed or denied.
     * In `change`, `allow` sets the permissions in allow and clears them from deny, `deny` does the reverse, and
     * `inherit` clears them from both. Every other bit stays as it was, including bits without a known name.
     * Returns a frozen object with the new allow and deny.
     * Throws HelperError when a permission is in more than one list, a name is unknown, `change` has another key or
     * `current` holds bits outside the unsigned 64-bit range.
     * An overwrite with both allow and deny at 0n has no effect, so remove it with channels.removePermissionOverwrite.
     * An overwrite read from Fluxer can carry bit 63, which cannot be written back, and Fluxer can still refuse bits
     * that the bot itself lacks
     *
     * @example
     * ```ts
     * import { permissionBits, type Client, type PermissionOverwrite } from "@neontechspace/fluxerly"
     * export async function muteChannelExample(
     *     client: Client,
     *     channelId: string,
     *     current: PermissionOverwrite | undefined,
     * ) {
     *     const { allow, deny } = permissionBits.patchOverwrite(current, {
     *         deny: ["SendMessages", "AddReactions"],
     *         inherit: ["ViewChannel"],
     *     })
     *     return await client.channels.setPermissionOverwrite(channelId, { id: "20", type: "role", allow, deny })
     * }
     * ```
     */
    patchOverwrite(
        current: Pick<PermissionOverwrite, "allow" | "deny"> | undefined,
        change: OverwritePatch,
    ): Readonly<Pick<PermissionOverwrite, "allow" | "deny">>
    /**
     * Return the permission bits that Fluxer would refuse when an overwrite changes from `current` to `next`, so the
     * change can be checked before the request is sent.
     * Unless the bot has Administrator, Fluxer lets it allow, or stop denying, only permissions it has in the overwrite's
     * channel, and answers missingPermissions otherwise. Removing an overwrite stops all of its denies.
     * Pass the overwrite as read as `current` and the one to write as `next`, with undefined for no overwrite, so a `next`
     * of undefined is a removal. Pass the bot's permission bits in that channel as `held`, such as the result of
     * `permissions.fetch` with a `channelId` or an entry of `permissions.fetchChannels`.
     * Returns 0n when nothing would be refused. That is always the case when `held` includes Administrator, and when the
     * change only denies bits or stops allowing them.
     * One call covers one overwrite. For `channels.edit` with a new list, call it for each target ID in either list. For a
     * category move with syncPermissionsOnMove, call it for each target ID in the channel's or the category's overwrites,
     * with the channel's bits. For `channels.create`, pass undefined as `current` and the parent category's bits as
     * `held`, or the community-wide bits when there is no parent, because Fluxer checks only the allow bits there.
     * Throws HelperError when an overwrite or `held` has the wrong type or bits outside the unsigned 64-bit range
     *
     * @example
     * ```ts
     * import { permissionBits, type Client, type PermissionOverwrite } from "@neontechspace/fluxerly"
     * export async function allowTtsExample(
     *     client: Client,
     *     guildId: string,
     *     channelId: string,
     *     botId: string,
     *     current: PermissionOverwrite | undefined,
     * ) {
     *     const held = await client.permissions.fetch({ guildId, userId: botId, channelId })
     *     if (held.isErr()) return held
     *     const next = permissionBits.patchOverwrite(current, { allow: ["SendTtsMessages"] })
     *     const refused = permissionBits.refusedGrants(current, next, held.value)
     *     if (refused !== 0n) return permissionBits.inspect(refused).names
     *     return await client.channels.setPermissionOverwrite(channelId, { id: "20", type: "role", ...next })
     * }
     * ```
     */
    refusedGrants(
        current: Pick<PermissionOverwrite, "allow" | "deny"> | undefined,
        next: Pick<PermissionOverwrite, "allow" | "deny"> | undefined,
        held: bigint,
    ): bigint
    /**
     * Return whether two overwrite lists are equal the way Fluxer compares them: The same target IDs, and for each ID the same type, allow and deny.
     * Order and other fields of the entries are ignored.
     * A channel whose overwrites equal its category's is synced with it. When `channels.edit`,
     * `channels.setPermissionOverwrite` or `channels.removePermissionOverwrite` changes the category's overwrites, Fluxer
     * copies the change to exactly those children, with no opt-out. Compare each child with the category before the
     * change to learn which channels it will rewrite.
     * Two empty lists are equal, so a category without overwrites also syncs every child without overwrites.
     * Throws HelperError for a value that is not an array, an entry with an invalid ID, type or bits, or a list that names
     * the same ID twice. Fluxer rejects duplicate IDs on write, so a list read from Fluxer never has one
     */
    sameOverwrites(first: readonly PermissionOverwrite[], second: readonly PermissionOverwrite[]): boolean
    /**
     * Return whether a value is one of the known Permissions keys, narrowing it to PermissionName.
     * Returns false for non-strings and unknown names without throwing
     */
    isName(value: unknown): value is PermissionName
    /**
     * Return whether an overwrite neither allows nor denies any permission, meaning both allow and deny are 0n.
     * An empty overwrite has no effect in Fluxer and can be removed with channels.removePermissionOverwrite.
     * Throws HelperError when overwrite is not an object with unsigned 64-bit bigint allow and deny fields
     */
    isEmptyOverwrite(overwrite: Pick<PermissionOverwrite, "allow" | "deny">): boolean
    /**
     * Return whether `current` grants every allow bit and denies every deny bit listed in `required`.
     * Passing undefined for `current` counts as an empty overwrite (`allow: 0n`, `deny: 0n`).
     * Throws HelperError when `current` is neither undefined nor an overwrite with unsigned 64-bit bigint allow and deny,
     * or when `required` is not an overwrite with unsigned 64-bit bigint allow and deny
     */
    overwriteSatisfies(
        current: Pick<PermissionOverwrite, "allow" | "deny"> | undefined,
        required: Pick<PermissionOverwrite, "allow" | "deny">,
    ): boolean
}>

/**
 * Work with sets of named permissions stored in a bigint bitfield, without writing bitwise expressions by hand.
 * Each method returns a plain value. Invalid names or values outside unsigned 64-bit bigint range throw HelperError.
 * These inspect stored flags only, they do not expand Administrator, apply channel overrides or decide whether an action is allowed
 *
 * @category Roles and permissions
 */
export const permissionBits: PermissionBitHelpers = /* @__PURE__ */ Object.freeze({
    from: (names: readonly PermissionName[]): bigint => valueOrThrow(namedPermissions(names, "permissionBits.from")),
    has(bits: bigint, permission: PermissionName): boolean {
        if (typeof bits !== "bigint" || bits < 0n || bits > largestPermissionBits)
            throw helperError("permissionBits.has", "permissionBits")
        if (typeof permission !== "string" || !Object.hasOwn(Permissions, permission))
            throw helperError("permissionBits.has", "permissionBits")
        const flag = Permissions[permission as PermissionName]
        return (bits & flag) === flag
    },
    hasAll(bits: bigint, names: readonly PermissionName[]): boolean {
        if (!validPermissionBits(bits)) throw helperError("permissionBits.hasAll", "permissionBits")
        const required = valueOrThrow(namedPermissions(names, "permissionBits.hasAll"))
        return (bits & required) === required
    },
    hasAny(bits: bigint, names: readonly PermissionName[]): boolean {
        if (!validPermissionBits(bits)) throw helperError("permissionBits.hasAny", "permissionBits")
        return (bits & valueOrThrow(namedPermissions(names, "permissionBits.hasAny"))) !== 0n
    },
    missing(bits: bigint, names: readonly PermissionName[]): readonly PermissionName[] {
        if (!validPermissionBits(bits)) throw helperError("permissionBits.missing", "permissionBits")
        valueOrThrow(namedPermissions(names, "permissionBits.missing"))
        return Object.freeze([...new Set(names)].filter((name) => (bits & Permissions[name]) !== Permissions[name]))
    },
    inspect(bits: bigint): PermissionBitInspection {
        if (!validPermissionBits(bits)) throw helperError("permissionBits.inspect", "permissionBits")
        return Object.freeze({
            names: Object.freeze(permissionNames.filter((name) => (bits & Permissions[name]) === Permissions[name])),
            unknownBits: bits & (largestPermissionBits ^ knownPermissionBits),
        })
    },
    toDecimal(bits: bigint): string {
        if (!validPermissionBits(bits)) throw helperError("permissionBits.toDecimal", "permissionBits")
        return bits.toString()
    },
    label(name: PermissionName): string {
        if (typeof name !== "string" || !Object.hasOwn(Permissions, name))
            throw helperError("permissionBits.label", "permissionBits")
        return permissionLabel(name)
    },
    overwrite: (input: PermissionOverwriteInput): PermissionOverwrite => valueOrThrow(buildOverwrite(input)),
    patchOverwrite: (
        current: Pick<PermissionOverwrite, "allow" | "deny"> | undefined,
        change: OverwritePatch,
    ): Readonly<Pick<PermissionOverwrite, "allow" | "deny">> => valueOrThrow(patchedOverwrite(current, change)),
    refusedGrants: (
        current: Pick<PermissionOverwrite, "allow" | "deny"> | undefined,
        next: Pick<PermissionOverwrite, "allow" | "deny"> | undefined,
        held: bigint,
    ): bigint => valueOrThrow(refusedGrantBits(current, next, held)),
    sameOverwrites: (first: readonly PermissionOverwrite[], second: readonly PermissionOverwrite[]): boolean =>
        valueOrThrow(sameOverwriteLists(first, second)),
    isName(value: unknown): value is PermissionName {
        return typeof value === "string" && Object.hasOwn(Permissions, value)
    },
    isEmptyOverwrite(overwrite: Pick<PermissionOverwrite, "allow" | "deny">): boolean {
        if (overwrite === undefined) throw helperError("permissionBits.isEmptyOverwrite", "permissionBits")
        const bits = overwriteBits(overwrite)
        if (bits === null) throw helperError("permissionBits.isEmptyOverwrite", "permissionBits")
        return bits.allow === 0n && bits.deny === 0n
    },
    overwriteSatisfies(
        current: Pick<PermissionOverwrite, "allow" | "deny"> | undefined,
        required: Pick<PermissionOverwrite, "allow" | "deny">,
    ): boolean {
        const actual = overwriteBits(current)
        const needed = required === undefined ? null : overwriteBits(required)
        if (actual === null || needed === null) throw helperError("permissionBits.overwriteSatisfies", "permissionBits")
        return (actual.allow & needed.allow) === needed.allow && (actual.deny & needed.deny) === needed.deny
    },
})

/**
 * Methods of the links helper, which builds Fluxer channel, message and installation URLs.
 * Each method returns the URL directly and throws HelperError for invalid input
 *
 * @category Builders and formatting
 */
export type LinkHelpers = Readonly<{
    /**
     * Build a hosted community-channel or direct-message URL from `{ id, guildId }` for a community channel or `{ id }` for a private conversation.
     * DirectMessageChannel inputs use Fluxer's `/channels/@me/:channelId` route.
     * Throws HelperError for invalid decimal IDs.
     * A URL does not prove the channel exists or the reader can open it
     */
    channel(target: ChannelLinkTarget): string
    /**
     * Build a hosted message URL in the supplied actual community-channel or direct-message context.
     * Message and channel IDs must match, otherwise the call throws HelperError.
     * Private versus community context is not inferred from the message alone, and access is not checked
     */
    message(message: MessageReference, channel: ChannelLinkTarget): string
    /**
     * Build a URL for Fluxer's bot-installation flow from an application ID, with the fixed `bot` scope and optional unsigned 64-bit permissions.
     * The hosted `links` export and instance links both open the web app's installation page directly.
     * Throws HelperError for invalid IDs or options, and an alternate origin or scope is not accepted.
     * This does not open the page, install the bot, authorize permissions or check whether the application exists
     */
    installation(applicationId: string, options?: InstallationLinkOptions): string
}>

// Hosted Fluxer's web app. Instance links swap this base for the instance's own web app
const hostedWebapp = "https://fluxer.com"

/**
 * Make URLs for opening channels, messages or bot installation in the hosted Fluxer app at fluxer.com.
 * Each method returns the URL directly and throws HelperError for invalid input. No browser is opened and no access or
 * existence check is made
 *
 * @example
 * ```ts
 * import { format, links, type GuildChannel } from "@neontechspace/fluxerly"
 *
 * export function helpersExample(userId: string, messageId: string, channel: GuildChannel) {
 *     return {
 *         escaped: format.escapeMarkdown("@everyone: **literal**"),
 *         mention: format.userMention(userId),
 *         message: links.message({ id: messageId, channelId: channel.id }, channel),
 *     }
 * }
 * ```
 *
 * @category Builders and formatting
 */
export const links: LinkHelpers = /* @__PURE__ */ Object.freeze({
    channel(target: ChannelLinkTarget): string {
        const { id, guildId } = valueOrThrow(channelLink(target, "links.channel"))
        return guildId === null ? `${hostedWebapp}/channels/@me/${id}` : `${hostedWebapp}/channels/${guildId}/${id}`
    },
    message(message: MessageReference, channel: ChannelLinkTarget): string {
        const resolvedChannel = valueOrThrow(channelLink(channel, "links.message"))
        const id = markupId(message?.id, "links.message")
        if (!id.ok || inputId(message?.channelId) !== resolvedChannel.id) throw helperError("links.message", "link")
        return resolvedChannel.guildId === null
            ? `${hostedWebapp}/channels/@me/${resolvedChannel.id}/${id.value}`
            : `${hostedWebapp}/channels/${resolvedChannel.guildId}/${resolvedChannel.id}/${id.value}`
    },
    installation(applicationId: string, options?: InstallationLinkOptions): string {
        return `${hostedWebapp}/oauth2/authorize?${installationQuery(applicationId, options)}`
    },
})

function installationQuery(applicationId: string, options: InstallationLinkOptions | undefined): URLSearchParams {
    const id = valueOrThrow(markupId(applicationId, "links.installation"))
    const permissions = valueOrThrow(installationPermissions(options))
    const query = new URLSearchParams({ client_id: id, scope: "bot" })
    if (permissions !== undefined) query.set("permissions", permissions)
    return query
}

/**
 * Make channel, message and installation URLs for a validated instance web-app base
 *
 * The hosted `links` export is unchanged.
 * This factory keeps its local input checks, including thrown HelperError. Channel and message URLs replace only the
 * hosted application base, and installation URLs open the instance web app's installation page directly.
 * No network request occurs
 *
 * @category Builders and formatting
 */
export function createInstanceLinks(webapp: string): LinkHelpers {
    const project = (url: string): string => `${webapp}${url.slice(hostedWebapp.length)}`
    return Object.freeze({
        channel: (...input: Parameters<typeof links.channel>) => project(links.channel(...input)),
        message: (...input: Parameters<typeof links.message>) => project(links.message(...input)),
        installation: (...input: Parameters<typeof links.installation>) =>
            `${webapp}/oauth2/authorize?${installationQuery(...input)}`,
    })
}
