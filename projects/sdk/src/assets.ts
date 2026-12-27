import { operationErrorMessage } from "./api-errors.js"
import { ConfigurationError, FluxerlyError, operationDetails } from "./errors.js"
import { GuildMemberProfileFlags } from "./guilds.js"
import type { Guild, GuildMember, GuildRole } from "./guilds.js"
import { pureErr, pureOk, valueOrThrow, type PureResult } from "./helpers.js"
import { inputId } from "./internal/decode/primitives.js"
import type { GuildEmoji, GuildSticker } from "./expressions.js"
import type { SoundboardSound } from "./soundboard.js"
import type { DirectMessageChannel, ProfileBadge, User, UserProfileFields } from "./users.js"
import type { Webhook } from "./webhooks.js"

const mediaOrigin = "https://fluxerusercontent.com"
const staticOrigin = "https://fluxerstatic.com"
const mediaOriginPrefix = `${mediaOrigin}/`
const staticOriginPrefix = `${staticOrigin}/`
const largestSize = 4_294_967_295
const maxHashLength = 128
const hashPattern = /^[A-Za-z0-9_]+$/u
const assetBaseSchemePattern = /^https?:\/\//iu
const assetBaseDotSegmentPattern = /^(?:\.|%2e){1,2}$/iu
// oxlint-disable-next-line no-control-regex -- rejects ASCII control characters, whitespace and unsafe delimiters inside base URLs
const assetBaseForbiddenPattern = /[\u0000-\u0020\u007f\s\\?#]/u

function normalizeInstanceAssetBase(value: unknown, field: "media" | "staticCdn"): string {
    const message = `Instance ${field} base URL must be a valid HTTP or HTTPS base URL without credentials, query or fragment`
    if (typeof value !== "string" || value.length === 0 || value.trim() !== value) {
        throw new ConfigurationError("instance", message)
    }
    if (assetBaseForbiddenPattern.test(value)) {
        throw new ConfigurationError("instance", message)
    }
    const schemeMatch = assetBaseSchemePattern.exec(value)
    if (schemeMatch === null) throw new ConfigurationError("instance", message)
    const afterScheme = value.slice(schemeMatch[0].length)
    const pathStart = afterScheme.indexOf("/")
    const authority = pathStart === -1 ? afterScheme : afterScheme.slice(0, pathStart)
    if (authority.length === 0 || authority.includes("@")) {
        throw new ConfigurationError("instance", message)
    }
    if (pathStart !== -1) {
        const rawPath = afterScheme.slice(pathStart + 1)
        for (const segment of rawPath.split("/")) {
            if (segment.length > 0 && assetBaseDotSegmentPattern.test(segment)) {
                throw new ConfigurationError("instance", message)
            }
        }
    }
    let parsed: URL
    try {
        parsed = new URL(value)
    } catch {
        // allow-silent: Invalid URL syntax is reported through ConfigurationError
        throw new ConfigurationError("instance", message)
    }
    if (
        (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
        parsed.hostname.length === 0 ||
        parsed.username !== "" ||
        parsed.password !== "" ||
        parsed.search !== "" ||
        parsed.hash !== ""
    ) {
        throw new ConfigurationError("instance", message)
    }
    return value.replace(/\/+$/u, "")
}

/**
 * Choose the image format for an asset URL. WebP is the default. Sticker URLs do not accept this choice
 *
 * @category Builders and formatting
 */
export const AssetFormats: Readonly<{
    /** Static PNG image, use animated false for an animated source */
    Png: "png"
    /** Static JPEG image, use animated false for an animated source */
    Jpeg: "jpeg"
    /** WebP image, supports static images and animation */
    Webp: "webp"
    /** GIF image, can preserve animation */
    Gif: "gif"
    /** Animated PNG image, can preserve animation */
    Apng: "apng"
}> = /* @__PURE__ */ Object.freeze({
    Png: "png",
    Jpeg: "jpeg",
    Webp: "webp",
    Gif: "gif",
    Apng: "apng",
})

/**
 * One image encoding the hosted Fluxer media proxy can produce
 *
 * @category Builders and formatting
 */
export type AssetFormat = (typeof AssetFormats)[keyof typeof AssetFormats]

/**
 * Image quality levels accepted by Fluxer's media proxy
 *
 * @category Builders and formatting
 */
export const AssetQualities: Readonly<{
    /** Lower-bandwidth lossy output */
    Low: "low"
    /** Higher-detail lossy output */
    High: "high"
    /** Lossless output where the chosen format supports it */
    Lossless: "lossless"
    /** Let Fluxer's media proxy choose output quality */
    Auto: "auto"
}> = /* @__PURE__ */ Object.freeze({
    Low: "low",
    High: "high",
    Lossless: "lossless",
    Auto: "auto",
})

/**
 * One image quality setting accepted by Fluxer's media proxy
 *
 * @category Builders and formatting
 */
export type AssetQuality = (typeof AssetQualities)[keyof typeof AssetQualities]

/** Choose the format, size, quality, download behavior and animation to request in an asset URL.
 * Unknown keys or invalid values throw AssetUrlError, even when the target has no image
 *
 * @category Builders and formatting
 */
export interface AssetUrlOptions {
    /** Requested image size in pixels, an integer from 0 through 4_294_967_295.
     * Omit it to leave size selection to Fluxer. The helper sends it unchanged, Fluxer selects a supported size for that asset
     */
    readonly size?: number
    /** Requested output encoding. `Webp` is requested when omitted. A successful download can contain the original image with its original encoding and dimensions if Fluxer cannot transform it. Check the response Content-Type and image data */
    readonly format?: AssetFormat
    /** Request animation or a still image. When omitted, animated asset hashes or emoji metadata select animation.
     * Requesting animation with Png or Jpeg throws AssetUrlError, choose animated false to request a still image instead
     */
    readonly animated?: boolean
    /** Requested media-proxy output quality from AssetQualities. Omit to let Fluxer choose */
    readonly quality?: AssetQuality
    /** Request Content-Disposition attachment download headers when true. Omit to leave Fluxer's default inline delivery */
    readonly download?: boolean
}

/**
 * Choose format and small-size selection when building a static profile-badge URL.
 * Unknown keys or invalid values throw AssetUrlError
 *
 * @category Builders and formatting
 */
export interface ProfileBadgeAssetUrlOptions {
    /** Requested static badge image encoding from AssetFormats. Defaults to Webp */
    readonly format?: AssetFormat
    /** Prefer badge.smallAsset when present (for badges rendered at 20 pixels or smaller), falling back to badge.asset. Defaults to false */
    readonly small?: boolean
}

/** Choose sticker size and animation. There is no format option because Fluxer chooses the sticker encoding.
 * Unknown keys or invalid values throw AssetUrlError
 *
 * @category Builders and formatting
 */
export interface StickerAssetUrlOptions {
    /** Requested size in pixels, an integer from 0 through 4_294_967_295. Omit to leave size selection to Fluxer, the helper does not resize it locally */
    readonly size?: number
    /** Override the sticker's animated metadata. Animated stickers return their GIF source, other stickers return WebP */
    readonly animated?: boolean
}

/** The SDK could not make an asset URL from the supplied input.
 * The operation identifies the helper. The reason identifies which part was invalid.
 * Asset helpers throw this for invalid input in both the default and native APIs, because passing it is a programming mistake.
 * Inside Effect code, such a throw becomes a defect rather than a typed failure. It does not store the rejected value
 *
 * @category Errors
 */
export class AssetUrlError extends FluxerlyError {
    /** Stable expected-failure discriminator */
    readonly _tag = "AssetUrlError"

    constructor(
        /** Asset helper that rejected the input */
        readonly operation:
            | "assets.avatar"
            | "assets.userBanner"
            | "assets.defaultAvatar"
            | "assets.displayAvatar"
            | "assets.memberAvatar"
            | "assets.memberBanner"
            | "assets.displayMemberAvatar"
            | "assets.displayMemberBanner"
            | "assets.directMessageIcon"
            | "assets.webhookAvatar"
            | "assets.profileBadge"
            | "assets.guildIcon"
            | "assets.guildBanner"
            | "assets.guildSplash"
            | "assets.guildEmbedSplash"
            | "assets.roleIcon"
            | "assets.emoji"
            | "assets.sticker"
            | "assets.soundboardSound",
        /** Whether the structural target, decimal ID, asset hash, or transform options were invalid */
        readonly reason: "target" | "id" | "hash" | "options",
        /** Optional underlying failure retained as the error's cause */
        options?: { readonly cause?: unknown },
    ) {
        super(assetErrorMessage(operation, reason), {
            code: `asset.${reason}`,
            hint: assetErrorHint(operation, reason),
            cause: options?.cause,
            details: operationDetails({ operation, reason }),
        })
        this.name = this._tag
    }
}

type AssetOperation = AssetUrlError["operation"]

/** Suggested next step for an AssetUrlError, without the rejected value */
function assetErrorHint(operation: AssetOperation, reason: AssetUrlError["reason"]): string {
    switch (reason) {
        case "target":
            if (operation === "assets.displayMemberAvatar")
                return "Pass a Member and its matching User with the same id"
            if (operation === "assets.displayMemberBanner")
                return "Pass a UserProfile and its matching Member with the same user ID"
            if (operation === "assets.profileBadge")
                return "Pass a ProfileBadge object with nullable asset and assetUrl fields"
            if (operation === "assets.emoji" || operation === "assets.sticker")
                return "Pass the GuildEmoji or GuildSticker returned by Fluxer, or an object with a decimal id and boolean animated"
            return "Pass the object returned by Fluxer, such as a User, Guild, Member, Role, Webhook, DirectMessageChannel, GuildEmoji or Sticker"
        case "id":
            return "Keep Fluxer IDs as decimal strings rather than numbers"
        case "hash":
            return "Pass the asset hash string from Fluxer, or check that the hash is non-null before building a custom asset URL"
        case "options":
            if (operation === "assets.sticker") return "Pass only size (0 through 4,294,967,295) and boolean animated"
            if (operation === "assets.profileBadge") return "Pass only format from AssetFormats and boolean small"
            return "Pass only size (0 through 4,294,967,295), format from AssetFormats, quality from AssetQualities, boolean animated and boolean download. Set animated to false when requesting png or jpeg"
    }
}

/** Describe what the asset helper accepts, without the rejected value */
function assetErrorMessage(operation: AssetOperation, reason: AssetUrlError["reason"]): string {
    const explanation =
        reason === "id"
            ? "IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly"
            : reason === "hash"
              ? "Asset hashes must be strings of at most 128 letters, digits or underscores, or null when there is no custom image"
              : reason === "options"
                ? operation === "assets.sticker"
                    ? "Sticker URL options may contain only size, an integer from 0 through 4,294,967,295, and a boolean animated"
                    : operation === "assets.profileBadge"
                      ? "Profile badge URL options may contain only a format from AssetFormats and a boolean small"
                      : "Asset URL options may contain only size, an integer from 0 through 4,294,967,295, a format from AssetFormats, a quality from AssetQualities, a boolean animated and a boolean download. Animated images cannot use png or jpeg"
                : operation === "assets.emoji" || operation === "assets.sticker"
                  ? "The target must be an object with a decimal id and a boolean animated"
                  : operation === "assets.displayMemberAvatar"
                    ? "The target must be an object, and the member must belong to the given user"
                    : operation === "assets.displayMemberBanner"
                      ? "The target must be a profile and member object belonging to the same user"
                      : operation === "assets.profileBadge"
                        ? "The target must be a profile badge object with nullable asset and assetUrl fields"
                        : "The target must be an object with the fields this helper documents"
    return operationErrorMessage({
        subject: "Asset helper",
        operation,
        reason: "input",
        outcome: "notDispatched",
        inputExplanation: explanation,
    })
}
type AssetHash = string | null | undefined
type AssetOptions = Readonly<{
    size?: number
    format: AssetFormat
    animated?: boolean
    quality?: AssetQuality
    download?: boolean
}>

function assetError(operation: AssetOperation, reason: AssetUrlError["reason"]): AssetUrlError {
    return new AssetUrlError(operation, reason)
}

function mapPure<A, B>(result: PureResult<A, AssetUrlError>, fn: (value: A) => B): PureResult<B, AssetUrlError> {
    return result.ok ? pureOk(fn(result.value)) : result
}

function target(value: unknown, operation: AssetOperation): PureResult<Record<string, unknown>, AssetUrlError> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? pureOk(value as Record<string, unknown>)
        : pureErr(assetError(operation, "target"))
}

function id(value: unknown, operation: AssetOperation): PureResult<string, AssetUrlError> {
    const trimmed = inputId(value)
    return trimmed === undefined ? pureErr(assetError(operation, "id")) : pureOk(trimmed)
}

function hash(value: unknown, operation: AssetOperation): PureResult<string, AssetUrlError> {
    return typeof value === "string" && value.length <= maxHashLength && value !== "a_" && hashPattern.test(value)
        ? pureOk(value)
        : pureErr(assetError(operation, "hash"))
}

function optionalHash(value: unknown, operation: AssetOperation): PureResult<AssetHash, AssetUrlError> {
    if (value === undefined || value === null) return pureOk(value)
    return hash(value, operation)
}

function userTarget(
    value: unknown,
    operation: AssetOperation,
): PureResult<Readonly<{ id: string; avatar: string | null }>, AssetUrlError> {
    const resolved = target(value, operation)
    if (!resolved.ok) return resolved
    const userId = id(resolved.value.id, operation)
    if (!userId.ok) return userId
    if (resolved.value.avatar === null) return pureOk({ id: userId.value, avatar: null })
    return mapPure(hash(resolved.value.avatar, operation), (avatar) => ({ id: userId.value, avatar }))
}

function memberTarget(
    value: unknown,
    property: "avatar" | "banner",
    operation: AssetOperation,
): PureResult<Readonly<{ guildId: string; userId: string; asset: AssetHash; profileFlags?: unknown }>, AssetUrlError> {
    const resolved = target(value, operation)
    if (!resolved.ok) return resolved
    const guildId = id(resolved.value.guildId, operation)
    if (!guildId.ok) return guildId
    const userId = id(resolved.value.userId, operation)
    if (!userId.ok) return userId
    const asset = optionalHash(resolved.value[property], operation)
    if (!asset.ok) return asset
    return pureOk({
        guildId: guildId.value,
        userId: userId.value,
        asset: asset.value,
        ...(operation === "assets.displayMemberAvatar" || operation === "assets.displayMemberBanner"
            ? { profileFlags: resolved.value.profileFlags }
            : {}),
    })
}

function guildTarget(
    value: unknown,
    property: "icon" | "banner" | "splash" | "embedSplash",
    operation: AssetOperation,
): PureResult<Readonly<{ id: string; asset: AssetHash }>, AssetUrlError> {
    const resolved = target(value, operation)
    if (!resolved.ok) return resolved
    const guildId = id(resolved.value.id, operation)
    if (!guildId.ok) return guildId
    return mapPure(optionalHash(resolved.value[property], operation), (asset) => ({ id: guildId.value, asset }))
}

function expressionTarget(
    value: unknown,
    operation: "assets.emoji" | "assets.sticker",
): PureResult<Readonly<{ id: string; animated: boolean }>, AssetUrlError> {
    const resolved = target(value, operation)
    if (!resolved.ok) return resolved
    const expressionId = id(resolved.value.id, operation)
    if (!expressionId.ok) return expressionId
    return typeof resolved.value.animated === "boolean"
        ? pureOk({ id: expressionId.value, animated: resolved.value.animated })
        : pureErr(assetError(operation, "target"))
}

const imageOptionKeys = /* @__PURE__ */ new Set(["size", "format", "animated", "quality", "download"])
const qualityValues = /* @__PURE__ */ new Set<string>(/* @__PURE__ */ Object.values(AssetQualities))

function imageOptions(
    value: unknown,
    operation: AssetOperation,
    defaultAnimated: boolean | undefined,
    includeDefaultAnimated: boolean,
): PureResult<AssetOptions, AssetUrlError> {
    if (value === undefined)
        return pureOk({
            format: AssetFormats.Webp,
            ...(includeDefaultAnimated && defaultAnimated ? { animated: true } : {}),
        })
    const resolved = target(value, operation)
    if (!resolved.ok) return pureErr(assetError(operation, "options"))
    if (!Object.keys(resolved.value).every((key) => imageOptionKeys.has(key)))
        return pureErr(assetError(operation, "options"))

    const inputSize = resolved.value.size
    if (
        inputSize !== undefined &&
        (typeof inputSize !== "number" || !Number.isInteger(inputSize) || inputSize < 0 || inputSize > largestSize)
    )
        return pureErr(assetError(operation, "options"))
    const size = typeof inputSize === "number" ? inputSize : undefined
    const inputFormat = resolved.value.format
    if (
        inputFormat !== undefined &&
        (typeof inputFormat !== "string" || !Object.values(AssetFormats).includes(inputFormat as AssetFormat))
    )
        return pureErr(assetError(operation, "options"))
    const format: AssetFormat = typeof inputFormat === "string" ? (inputFormat as AssetFormat) : AssetFormats.Webp
    const inputAnimated = resolved.value.animated
    if (inputAnimated !== undefined && typeof inputAnimated !== "boolean")
        return pureErr(assetError(operation, "options"))
    const animated = typeof inputAnimated === "boolean" ? inputAnimated : undefined
    const inputQuality = resolved.value.quality
    if (inputQuality !== undefined && (typeof inputQuality !== "string" || !qualityValues.has(inputQuality)))
        return pureErr(assetError(operation, "options"))
    const quality = typeof inputQuality === "string" ? (inputQuality as AssetQuality) : undefined
    const inputDownload = resolved.value.download
    if (inputDownload !== undefined && typeof inputDownload !== "boolean")
        return pureErr(assetError(operation, "options"))
    const download = typeof inputDownload === "boolean" ? inputDownload : undefined

    const effectiveAnimated = animated ?? defaultAnimated
    if (effectiveAnimated === true && (format === AssetFormats.Png || format === AssetFormats.Jpeg))
        return pureErr(assetError(operation, "options"))
    return pureOk({
        ...(size === undefined ? {} : { size }),
        format,
        ...(animated === undefined
            ? includeDefaultAnimated && defaultAnimated === true
                ? { animated: true }
                : {}
            : { animated }),
        ...(quality === undefined ? {} : { quality }),
        ...(download === undefined ? {} : { download }),
    })
}

function badgeOptions(
    value: unknown,
    operation: "assets.profileBadge",
): PureResult<Readonly<{ format: AssetFormat; small: boolean }>, AssetUrlError> {
    if (value === undefined) return pureOk({ format: AssetFormats.Webp, small: false })
    const resolved = target(value, operation)
    if (!resolved.ok) return pureErr(assetError(operation, "options"))
    if (!Object.keys(resolved.value).every((key) => key === "format" || key === "small"))
        return pureErr(assetError(operation, "options"))
    const inputFormat = resolved.value.format
    if (
        inputFormat !== undefined &&
        (typeof inputFormat !== "string" || !Object.values(AssetFormats).includes(inputFormat as AssetFormat))
    )
        return pureErr(assetError(operation, "options"))
    const inputSmall = resolved.value.small
    if (inputSmall !== undefined && typeof inputSmall !== "boolean") return pureErr(assetError(operation, "options"))
    return pureOk({
        format: typeof inputFormat === "string" ? (inputFormat as AssetFormat) : AssetFormats.Webp,
        small: inputSmall === true,
    })
}

function stickerOptions(
    value: unknown,
    operation: "assets.sticker",
    defaultAnimated: boolean,
): PureResult<Omit<AssetOptions, "format">, AssetUrlError> {
    if (value === undefined) return pureOk(defaultAnimated ? { animated: true } : {})
    const resolved = target(value, operation)
    if (!resolved.ok) return pureErr(assetError(operation, "options"))
    if (!Object.keys(resolved.value).every((key) => key === "size" || key === "animated"))
        return pureErr(assetError(operation, "options"))

    const inputSize = resolved.value.size
    if (
        inputSize !== undefined &&
        (typeof inputSize !== "number" || !Number.isInteger(inputSize) || inputSize < 0 || inputSize > largestSize)
    )
        return pureErr(assetError(operation, "options"))
    const size = typeof inputSize === "number" ? inputSize : undefined
    const inputAnimated = resolved.value.animated
    if (inputAnimated !== undefined && typeof inputAnimated !== "boolean")
        return pureErr(assetError(operation, "options"))
    const animated = typeof inputAnimated === "boolean" ? inputAnimated : undefined
    return pureOk({
        ...(size === undefined ? {} : { size }),
        ...(animated === undefined ? (defaultAnimated ? { animated: true } : {}) : { animated }),
    })
}

function mediaUrl(path: string, options: Omit<AssetOptions, "format">): string {
    const query = new URLSearchParams()
    if (options.size !== undefined) query.set("size", String(options.size))
    if (options.animated !== undefined) query.set("animated", String(options.animated))
    if (options.quality !== undefined) query.set("quality", options.quality)
    if (options.download !== undefined) query.set("download", String(options.download))
    const suffix = query.size === 0 ? "" : `?${query}`
    return `${mediaOrigin}${path}${suffix}`
}

function ownerAsset(
    ownerId: string,
    assetHash: string,
    path: (id: string, hash: string, format: AssetFormat) => string,
    options: AssetUrlOptions | undefined,
    operation: AssetOperation,
): PureResult<string, AssetUrlError> {
    return mapPure(imageOptions(options, operation, assetHash.startsWith("a_"), false), (resolved) =>
        mediaUrl(path(ownerId, assetHash, resolved.format), resolved),
    )
}

function staticDefaultAvatar(userId: string): string {
    return `${staticOrigin}/avatars/${BigInt(userId) % 6n}.png`
}

function validateImageOptions(
    options: AssetUrlOptions | undefined,
    operation: AssetOperation,
): PureResult<void, AssetUrlError> {
    return mapPure(imageOptions(options, operation, undefined, false), () => undefined)
}

function displayUserAvatar(
    user: Readonly<{ id: string; avatar: string | null }>,
    options: AssetUrlOptions | undefined,
    operation: "assets.displayAvatar" | "assets.displayMemberAvatar",
): PureResult<string, AssetUrlError> {
    return user.avatar === null
        ? mapPure(validateImageOptions(options, operation), () => staticDefaultAvatar(user.id))
        : ownerAsset(user.id, user.avatar, (id, hash, format) => `/avatars/${id}/${hash}.${format}`, options, operation)
}

function absentOrOwnerAsset(
    ownerId: string,
    assetHash: AssetHash,
    path: (id: string, hash: string, format: AssetFormat) => string,
    options: AssetUrlOptions | undefined,
    operation: AssetOperation,
): PureResult<string | null | undefined, AssetUrlError> {
    return assetHash === undefined
        ? mapPure(validateImageOptions(options, operation), () => undefined)
        : assetHash === null
          ? mapPure(validateImageOptions(options, operation), () => null)
          : ownerAsset(ownerId, assetHash, path, options, operation)
}

function memberProfileFlags(
    value: unknown,
    operation: "assets.displayMemberAvatar" | "assets.displayMemberBanner",
): PureResult<number | null | undefined, AssetUrlError> {
    if (value === undefined || value === null) return pureOk(value)
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647
        ? pureOk(value)
        : pureErr(assetError(operation, "target"))
}

/**
 * Methods of the assets helper, which builds URLs for avatars, banners, community images, emoji, stickers and soundboard sounds.
 * Each method returns its URL, null or undefined directly and throws AssetUrlError for an invalid target, ID, hash or option
 *
 * @category Builders and formatting
 */
export type AssetHelpers = Readonly<{
    /**
     * Build an account-banner URL from a users.fetchProfile result, using only user.id and profile.banner.
     * A null banner stays null, even when a limited profile withheld the banner, so null does not prove that the account has no banner.
     * Uses AssetUrlOptions' WebP default and transform validation, without fetching, selecting a community banner or verifying existence or access
     */
    userBanner(
        profile: Readonly<{
            /** Account identity from users.fetchProfile, used to select the banner's owner */
            user: Pick<User, "id">
            /** Observed banner hash, or null when this profile response does not provide one */
            profile: Pick<UserProfileFields, "banner">
        }>,
        options?: AssetUrlOptions,
    ): string | null
    /**
     * Build the user's custom-avatar URL, or null when the avatar field is null.
     * Uses only the supplied id and avatar fields, and no profile is fetched.
     * An omitted avatar is invalid and throws AssetUrlError
     */
    avatar(user: Pick<User, "id" | "avatar">, options?: AssetUrlOptions): string | null
    /**
     * Build Fluxer's static default-avatar URL from a canonical user ID.
     * Static defaults have no media transform query and do not depend on user-profile availability
     */
    defaultAvatar(userId: string): string
    /**
     * Build a URL suitable for displaying a user avatar, using the custom avatar or a static default when avatar is null.
     * Requires known user id and avatar fields.
     * It never produces null, and invalid targets or options throw AssetUrlError
     */
    displayAvatar(user: Pick<User, "id" | "avatar">, options?: AssetUrlOptions): string
    /**
     * Build the member's community avatar URL using only guildId, userId and avatar.
     * Produces undefined for an omitted avatar hash, or null for an explicitly absent avatar.
     * It does not choose a fallback, which displayMemberAvatar provides
     */
    memberAvatar(
        member: Pick<GuildMember, "guildId" | "userId" | "avatar">,
        options?: AssetUrlOptions,
    ): string | null | undefined
    /**
     * Build the member's community banner URL using only guildId, userId and banner.
     * Produces undefined for an omitted banner hash, or null for an explicitly absent banner.
     * It does not substitute the account banner
     */
    memberBanner(
        member: Pick<GuildMember, "guildId" | "userId" | "banner">,
        options?: AssetUrlOptions,
    ): string | null | undefined
    /**
     * Choose an avatar to display for a user in a community.
     * The user ID must match member.userId.
     * Normally chooses the member avatar, then the account avatar, then a static default, while AvatarUnset selects the static default directly.
     * Produces undefined if profileFlags is omitted or avatar is omitted without AvatarUnset.
     * Reads guildId, userId, avatar and profileFlags from the member, not banner.
     * Invalid targets or options throw AssetUrlError
     */
    displayMemberAvatar(
        user: Pick<User, "id" | "avatar">,
        member: Pick<GuildMember, "guildId" | "userId" | "avatar" | "profileFlags">,
        options?: AssetUrlOptions,
    ): string | undefined
    /**
     * Choose a banner to display for a user in a community.
     * The profile user ID must match member.userId.
     * Normally chooses the member banner, then the account banner from profile.profile.banner, while BannerUnset
     * selects null directly. Produces undefined when profileFlags is omitted or member.banner is omitted without
     * BannerUnset. Produces null when neither banner is set or BannerUnset is active.
     * Invalid targets or options throw AssetUrlError
     */
    displayMemberBanner(
        profile: Readonly<{
            /** Account identity from users.fetchProfile, used to verify the banner's owner */
            user: Pick<User, "id">
            /** Observed account banner hash, or null when absent or withheld */
            profile: Pick<UserProfileFields, "banner">
        }>,
        member: Pick<GuildMember, "guildId" | "userId" | "banner" | "profileFlags">,
        options?: AssetUrlOptions,
    ): string | null | undefined
    /**
     * Build a group direct-message icon URL from the conversation's id and icon.
     * A null icon stays null. An omitted icon is invalid and throws AssetUrlError
     */
    directMessageIcon(channel: Pick<DirectMessageChannel, "id" | "icon">, options?: AssetUrlOptions): string | null
    /**
     * Build a webhook avatar URL from the webhook's id and avatar.
     * A null avatar stays null. An omitted avatar is invalid and throws AssetUrlError
     */
    webhookAvatar(webhook: Pick<Webhook, "id" | "avatar">, options?: AssetUrlOptions): string | null
    /**
     * Resolve the image URL for a ProfileBadge from users.fetchProfile.
     * Returns badge.assetUrl directly when non-null, otherwise builds the static CDN badge URL from badge.smallAsset
     * (when options.small is true and smallAsset is set) or badge.asset with WebP as the default format.
     * Returns null for text-only badges where both assetUrl and the chosen asset hash are null
     */
    profileBadge(
        badge: Pick<ProfileBadge, "asset" | "assetUrl" | "smallAsset">,
        options?: ProfileBadgeAssetUrlOptions,
    ): string | null
    /**
     * Build a role icon URL from the role's id and icon. Role icons are never animated.
     * An omitted icon hash produces undefined, and an explicitly absent icon produces null. A role that shows an emoji has no image icon, so read its unicodeEmoji
     */
    roleIcon(role: Pick<GuildRole, "id" | "icon">, options?: AssetUrlOptions): string | null | undefined
    /**
     * Build a community icon URL from the community's id and icon.
     * An omitted icon hash produces undefined, and an explicitly absent icon produces null
     */
    guildIcon(guild: Pick<Guild, "id" | "icon">, options?: AssetUrlOptions): string | null | undefined
    /**
     * Build a community banner URL from the community's id and banner.
     * An omitted banner hash produces undefined, and an explicitly absent banner produces null
     */
    guildBanner(guild: Pick<Guild, "id" | "banner">, options?: AssetUrlOptions): string | null | undefined
    /**
     * Build the community's invite-background image URL from id and splash.
     * An omitted splash hash produces undefined, and an explicitly absent splash produces null
     */
    guildSplash(guild: Pick<Guild, "id" | "splash">, options?: AssetUrlOptions): string | null | undefined
    /**
     * Build the background image URL for an embedded community invite, using id and embedSplash.
     * An omitted embedSplash hash produces undefined, and an explicitly absent one produces null
     */
    guildEmbedSplash(guild: Pick<Guild, "id" | "embedSplash">, options?: AssetUrlOptions): string | null | undefined
    /**
     * Build a custom-emoji image URL from only its ID and animated metadata, without looking up the emoji.
     * Animated emoji request animation by default.
     * Choose Webp, Gif or Apng to preserve it, or animated false for a still image
     */
    emoji(emoji: Pick<GuildEmoji, "id" | "animated">, options?: AssetUrlOptions): string
    /**
     * Build a custom-sticker URL from only its ID and `animated` metadata.
     * Sticker format is intentionally absent, because Fluxer returns WebP except an animated sticker's GIF source
     */
    sticker(sticker: Pick<GuildSticker, "id" | "animated">, options?: StickerAssetUrlOptions): string
    /**
     * Build the address of a soundboard sound's audio file from its ID, for a community sound or one of Fluxer's default sounds.
     * Fluxer serves the uploaded MP3 or OGG file
     */
    soundboardSound(sound: Pick<SoundboardSound, "id">): string
}>

/** PureResult-returning URL builders behind the public asset and tryAssets helpers */
const assetUrls = /* @__PURE__ */ Object.freeze({
    userBanner(
        profile: Readonly<{
            user: Pick<User, "id">
            profile: Pick<UserProfileFields, "banner">
        }>,
        options?: AssetUrlOptions,
    ): PureResult<string | null, AssetUrlError> {
        const operation = "assets.userBanner"
        const resolved = target(profile, operation)
        if (!resolved.ok) return resolved
        const user = target(resolved.value.user, operation)
        if (!user.ok) return user
        const userId = id(user.value.id, operation)
        if (!userId.ok) return userId
        const fields = target(resolved.value.profile, operation)
        if (!fields.ok) return fields
        if (fields.value.banner === null) return mapPure(validateImageOptions(options, operation), () => null)
        const banner = hash(fields.value.banner, operation)
        if (!banner.ok) return banner
        return ownerAsset(
            userId.value,
            banner.value,
            (id, hash, format) => `/banners/${id}/${hash}.${format}`,
            options,
            operation,
        )
    },
    avatar(user: Pick<User, "id" | "avatar">, options?: AssetUrlOptions): PureResult<string | null, AssetUrlError> {
        const resolved = userTarget(user, "assets.avatar")
        if (!resolved.ok) return resolved
        return resolved.value.avatar === null
            ? mapPure(validateImageOptions(options, "assets.avatar"), () => null)
            : ownerAsset(
                  resolved.value.id,
                  resolved.value.avatar,
                  (id, hash, format) => `/avatars/${id}/${hash}.${format}`,
                  options,
                  "assets.avatar",
              )
    },
    defaultAvatar(userId: string): PureResult<string, AssetUrlError> {
        return mapPure(id(userId, "assets.defaultAvatar"), staticDefaultAvatar)
    },
    displayAvatar(user: Pick<User, "id" | "avatar">, options?: AssetUrlOptions): PureResult<string, AssetUrlError> {
        const resolved = userTarget(user, "assets.displayAvatar")
        if (!resolved.ok) return resolved
        return displayUserAvatar(resolved.value, options, "assets.displayAvatar")
    },
    memberAvatar(
        member: Pick<GuildMember, "guildId" | "userId" | "avatar">,
        options?: AssetUrlOptions,
    ): PureResult<string | null | undefined, AssetUrlError> {
        const resolved = memberTarget(member, "avatar", "assets.memberAvatar")
        if (!resolved.ok) return resolved
        return absentOrOwnerAsset(
            resolved.value.userId,
            resolved.value.asset,
            (id, hash, format) => `/guilds/${resolved.value.guildId}/users/${id}/avatars/${hash}.${format}`,
            options,
            "assets.memberAvatar",
        )
    },
    memberBanner(
        member: Pick<GuildMember, "guildId" | "userId" | "banner">,
        options?: AssetUrlOptions,
    ): PureResult<string | null | undefined, AssetUrlError> {
        const resolved = memberTarget(member, "banner", "assets.memberBanner")
        if (!resolved.ok) return resolved
        return absentOrOwnerAsset(
            resolved.value.userId,
            resolved.value.asset,
            (id, hash, format) => `/guilds/${resolved.value.guildId}/users/${id}/banners/${hash}.${format}`,
            options,
            "assets.memberBanner",
        )
    },
    displayMemberAvatar(
        user: Pick<User, "id" | "avatar">,
        member: Pick<GuildMember, "guildId" | "userId" | "avatar" | "profileFlags">,
        options?: AssetUrlOptions,
    ): PureResult<string | undefined, AssetUrlError> {
        const resolvedUser = userTarget(user, "assets.displayMemberAvatar")
        if (!resolvedUser.ok) return resolvedUser
        const resolvedMember = memberTarget(member, "avatar", "assets.displayMemberAvatar")
        if (!resolvedMember.ok) return resolvedMember
        if (resolvedUser.value.id !== resolvedMember.value.userId)
            return pureErr(assetError("assets.displayMemberAvatar", "target"))
        const profileFlags = memberProfileFlags(resolvedMember.value.profileFlags, "assets.displayMemberAvatar")
        if (!profileFlags.ok) return profileFlags
        if (profileFlags.value === undefined)
            return mapPure(validateImageOptions(options, "assets.displayMemberAvatar"), () => undefined)
        if (profileFlags.value !== null && (profileFlags.value & GuildMemberProfileFlags.AvatarUnset) !== 0)
            return mapPure(validateImageOptions(options, "assets.displayMemberAvatar"), () =>
                staticDefaultAvatar(resolvedUser.value.id),
            )
        if (resolvedMember.value.asset === undefined)
            return mapPure(validateImageOptions(options, "assets.displayMemberAvatar"), () => undefined)
        return resolvedMember.value.asset === null
            ? displayUserAvatar(resolvedUser.value, options, "assets.displayMemberAvatar")
            : ownerAsset(
                  resolvedMember.value.userId,
                  resolvedMember.value.asset,
                  (id, hash, format) => `/guilds/${resolvedMember.value.guildId}/users/${id}/avatars/${hash}.${format}`,
                  options,
                  "assets.displayMemberAvatar",
              )
    },
    displayMemberBanner(
        profile: Readonly<{
            user: Pick<User, "id">
            profile: Pick<UserProfileFields, "banner">
        }>,
        member: Pick<GuildMember, "guildId" | "userId" | "banner" | "profileFlags">,
        options?: AssetUrlOptions,
    ): PureResult<string | null | undefined, AssetUrlError> {
        const operation = "assets.displayMemberBanner"
        const resolvedProfile = target(profile, operation)
        if (!resolvedProfile.ok) return resolvedProfile
        const user = target(resolvedProfile.value.user, operation)
        if (!user.ok) return user
        const userId = id(user.value.id, operation)
        if (!userId.ok) return userId
        const fields = target(resolvedProfile.value.profile, operation)
        if (!fields.ok) return fields
        const accountBanner = fields.value.banner === null ? pureOk(null) : hash(fields.value.banner, operation)
        if (!accountBanner.ok) return accountBanner
        const resolvedMember = memberTarget(member, "banner", operation)
        if (!resolvedMember.ok) return resolvedMember
        if (userId.value !== resolvedMember.value.userId) return pureErr(assetError(operation, "target"))
        const profileFlags = memberProfileFlags(resolvedMember.value.profileFlags, operation)
        if (!profileFlags.ok) return profileFlags
        if (profileFlags.value === undefined) return mapPure(validateImageOptions(options, operation), () => undefined)
        if (profileFlags.value !== null && (profileFlags.value & GuildMemberProfileFlags.BannerUnset) !== 0)
            return mapPure(validateImageOptions(options, operation), () => null)
        if (resolvedMember.value.asset === undefined)
            return mapPure(validateImageOptions(options, operation), () => undefined)
        if (resolvedMember.value.asset !== null)
            return ownerAsset(
                resolvedMember.value.userId,
                resolvedMember.value.asset,
                (id, hash, format) => `/guilds/${resolvedMember.value.guildId}/users/${id}/banners/${hash}.${format}`,
                options,
                operation,
            )
        return accountBanner.value === null
            ? mapPure(validateImageOptions(options, operation), () => null)
            : ownerAsset(
                  userId.value,
                  accountBanner.value,
                  (id, hash, format) => `/banners/${id}/${hash}.${format}`,
                  options,
                  operation,
              )
    },
    directMessageIcon(
        channel: Pick<DirectMessageChannel, "id" | "icon">,
        options?: AssetUrlOptions,
    ): PureResult<string | null, AssetUrlError> {
        const operation = "assets.directMessageIcon"
        const resolved = target(channel, operation)
        if (!resolved.ok) return resolved
        const channelId = id(resolved.value.id, operation)
        if (!channelId.ok) return channelId
        if (resolved.value.icon === null) return mapPure(validateImageOptions(options, operation), () => null)
        const icon = hash(resolved.value.icon, operation)
        if (!icon.ok) return icon
        return ownerAsset(
            channelId.value,
            icon.value,
            (id, hash, format) => `/icons/${id}/${hash}.${format}`,
            options,
            operation,
        )
    },
    webhookAvatar(
        webhook: Pick<Webhook, "id" | "avatar">,
        options?: AssetUrlOptions,
    ): PureResult<string | null, AssetUrlError> {
        const operation = "assets.webhookAvatar"
        const resolved = userTarget(webhook, operation)
        if (!resolved.ok) return resolved
        return resolved.value.avatar === null
            ? mapPure(validateImageOptions(options, operation), () => null)
            : ownerAsset(
                  resolved.value.id,
                  resolved.value.avatar,
                  (id, hash, format) => `/avatars/${id}/${hash}.${format}`,
                  options,
                  operation,
              )
    },
    profileBadge(
        badge: Pick<ProfileBadge, "asset" | "assetUrl" | "smallAsset">,
        options?: ProfileBadgeAssetUrlOptions,
    ): PureResult<string | null, AssetUrlError> {
        const operation = "assets.profileBadge"
        const resolved = target(badge, operation)
        if (!resolved.ok) return resolved
        const rawAssetUrl = resolved.value.assetUrl
        if (rawAssetUrl !== null && (typeof rawAssetUrl !== "string" || rawAssetUrl.length === 0))
            return pureErr(assetError(operation, "target"))
        const rawAsset = resolved.value.asset
        const parsedAsset = rawAsset === null ? pureOk(null) : hash(rawAsset, operation)
        if (!parsedAsset.ok) return parsedAsset
        const rawSmall = resolved.value.smallAsset
        const parsedSmall = rawSmall === undefined ? pureOk(undefined) : hash(rawSmall, operation)
        if (!parsedSmall.ok) return parsedSmall
        const parsedOptions = badgeOptions(options, operation)
        if (!parsedOptions.ok) return parsedOptions
        if (rawAssetUrl !== null) return pureOk(rawAssetUrl)
        const selected = parsedOptions.value.small ? (parsedSmall.value ?? parsedAsset.value) : parsedAsset.value
        return selected === null
            ? pureOk(null)
            : pureOk(`${staticOrigin}/badges/${selected}.${parsedOptions.value.format}`)
    },
    roleIcon(
        role: Pick<GuildRole, "id" | "icon">,
        options?: AssetUrlOptions,
    ): PureResult<string | null | undefined, AssetUrlError> {
        const resolved = guildTarget(role, "icon", "assets.roleIcon")
        if (!resolved.ok) return resolved
        return absentOrOwnerAsset(
            resolved.value.id,
            resolved.value.asset,
            (id, hash, format) => `/role-icons/${id}/${hash}.${format}`,
            options,
            "assets.roleIcon",
        )
    },
    guildIcon(
        guild: Pick<Guild, "id" | "icon">,
        options?: AssetUrlOptions,
    ): PureResult<string | null | undefined, AssetUrlError> {
        const resolved = guildTarget(guild, "icon", "assets.guildIcon")
        if (!resolved.ok) return resolved
        return absentOrOwnerAsset(
            resolved.value.id,
            resolved.value.asset,
            (id, hash, format) => `/icons/${id}/${hash}.${format}`,
            options,
            "assets.guildIcon",
        )
    },
    guildBanner(
        guild: Pick<Guild, "id" | "banner">,
        options?: AssetUrlOptions,
    ): PureResult<string | null | undefined, AssetUrlError> {
        const resolved = guildTarget(guild, "banner", "assets.guildBanner")
        if (!resolved.ok) return resolved
        return absentOrOwnerAsset(
            resolved.value.id,
            resolved.value.asset,
            (id, hash, format) => `/banners/${id}/${hash}.${format}`,
            options,
            "assets.guildBanner",
        )
    },
    guildSplash(
        guild: Pick<Guild, "id" | "splash">,
        options?: AssetUrlOptions,
    ): PureResult<string | null | undefined, AssetUrlError> {
        const resolved = guildTarget(guild, "splash", "assets.guildSplash")
        if (!resolved.ok) return resolved
        return absentOrOwnerAsset(
            resolved.value.id,
            resolved.value.asset,
            (id, hash, format) => `/splashes/${id}/${hash}.${format}`,
            options,
            "assets.guildSplash",
        )
    },
    guildEmbedSplash(
        guild: Pick<Guild, "id" | "embedSplash">,
        options?: AssetUrlOptions,
    ): PureResult<string | null | undefined, AssetUrlError> {
        const resolved = guildTarget(guild, "embedSplash", "assets.guildEmbedSplash")
        if (!resolved.ok) return resolved
        return absentOrOwnerAsset(
            resolved.value.id,
            resolved.value.asset,
            (id, hash, format) => `/embed-splashes/${id}/${hash}.${format}`,
            options,
            "assets.guildEmbedSplash",
        )
    },
    emoji(emoji: Pick<GuildEmoji, "id" | "animated">, options?: AssetUrlOptions): PureResult<string, AssetUrlError> {
        const resolved = expressionTarget(emoji, "assets.emoji")
        if (!resolved.ok) return resolved
        return mapPure(imageOptions(options, "assets.emoji", resolved.value.animated, true), (assetOptions) =>
            mediaUrl(`/emojis/${resolved.value.id}.${assetOptions.format}`, assetOptions),
        )
    },
    sticker(
        sticker: Pick<GuildSticker, "id" | "animated">,
        options?: StickerAssetUrlOptions,
    ): PureResult<string, AssetUrlError> {
        const resolved = expressionTarget(sticker, "assets.sticker")
        if (!resolved.ok) return resolved
        return mapPure(stickerOptions(options, "assets.sticker", resolved.value.animated), (assetOptions) =>
            mediaUrl(`/stickers/${resolved.value.id}.webp`, assetOptions),
        )
    },
    soundboardSound(sound: Pick<SoundboardSound, "id">): PureResult<string, AssetUrlError> {
        const resolved = target(sound, "assets.soundboardSound")
        if (!resolved.ok) return resolved
        return mapPure(id(resolved.value.id, "assets.soundboardSound"), (soundId) =>
            mediaUrl(`/soundboard-sounds/${soundId}`, {}),
        )
    },
})

/**
 * Pure zero-dependency non-throwing asset URL builders returning PureResult
 *
 * @internal
 */
export type PureTryAssetHelpers = Readonly<{
    userBanner: typeof assetUrls.userBanner
    avatar: typeof assetUrls.avatar
    defaultAvatar: typeof assetUrls.defaultAvatar
    displayAvatar: typeof assetUrls.displayAvatar
    memberAvatar: typeof assetUrls.memberAvatar
    memberBanner: typeof assetUrls.memberBanner
    displayMemberAvatar: typeof assetUrls.displayMemberAvatar
    displayMemberBanner: typeof assetUrls.displayMemberBanner
    directMessageIcon: typeof assetUrls.directMessageIcon
    webhookAvatar: typeof assetUrls.webhookAvatar
    profileBadge: typeof assetUrls.profileBadge
    roleIcon: typeof assetUrls.roleIcon
    guildIcon: typeof assetUrls.guildIcon
    guildBanner: typeof assetUrls.guildBanner
    guildSplash: typeof assetUrls.guildSplash
    guildEmbedSplash: typeof assetUrls.guildEmbedSplash
    emoji: typeof assetUrls.emoji
    sticker: typeof assetUrls.sticker
    soundboardSound: typeof assetUrls.soundboardSound
}>

/**
 * Pure zero-dependency non-throwing asset helper core shared by the core, default and native API surfaces
 *
 * @internal
 */
export const tryAssets: PureTryAssetHelpers = assetUrls

/**
 * Make image URLs from user, member, community, emoji or sticker information already available to the caller.
 * Each method returns a URL, null or undefined directly, and throws AssetUrlError for invalid input, which indicates a programming mistake.
 * URLs use Fluxer's media and static CDN addresses. Making a URL does not fetch a profile, download an image or check that it exists.
 * If an optional image hash is undefined, the result is undefined because the field was not observed. If it is null, the result is null because no image was supplied.
 * These helpers do not transform attachment or embed URLs, refresh expired URLs or change caches
 *
 * @example
 * ```ts
 * import { assets, AssetFormats, type Guild, type GuildEmoji, type GuildMember, type User, type UserProfile } from "@neontechspace/fluxerly"
 *
 * export function assetsExample(user: Pick<User, "id" | "avatar">, member: Pick<GuildMember, "guildId" | "userId" | "avatar" | "profileFlags">, guild: Pick<Guild, "id" | "icon">, emoji: Pick<GuildEmoji, "id" | "animated">, profile: UserProfile) {
 *     const avatar = assets.displayAvatar(user, { size: 256, format: AssetFormats.Webp })
 *     const memberAvatar = assets.displayMemberAvatar(user, member, { size: 256 })
 *     const icon = assets.guildIcon(guild, { format: AssetFormats.Png })
 *     const emojiUrl = assets.emoji(emoji, { animated: emoji.animated })
 *     const banner = assets.userBanner(profile)
 *     return { avatar, memberAvatar, icon, emojiUrl, banner }
 * }
 * ```
 *
 * @category Builders and formatting
 */
export const assets: AssetHelpers = /* @__PURE__ */ Object.freeze({
    userBanner: (...input: Parameters<typeof assetUrls.userBanner>) => valueOrThrow(assetUrls.userBanner(...input)),
    avatar: (...input: Parameters<typeof assetUrls.avatar>) => valueOrThrow(assetUrls.avatar(...input)),
    defaultAvatar: (userId: string) => valueOrThrow(assetUrls.defaultAvatar(userId)),
    displayAvatar: (...input: Parameters<typeof assetUrls.displayAvatar>) =>
        valueOrThrow(assetUrls.displayAvatar(...input)),
    memberAvatar: (...input: Parameters<typeof assetUrls.memberAvatar>) =>
        valueOrThrow(assetUrls.memberAvatar(...input)),
    memberBanner: (...input: Parameters<typeof assetUrls.memberBanner>) =>
        valueOrThrow(assetUrls.memberBanner(...input)),
    displayMemberAvatar: (...input: Parameters<typeof assetUrls.displayMemberAvatar>) =>
        valueOrThrow(assetUrls.displayMemberAvatar(...input)),
    displayMemberBanner: (...input: Parameters<typeof assetUrls.displayMemberBanner>) =>
        valueOrThrow(assetUrls.displayMemberBanner(...input)),
    directMessageIcon: (...input: Parameters<typeof assetUrls.directMessageIcon>) =>
        valueOrThrow(assetUrls.directMessageIcon(...input)),
    webhookAvatar: (...input: Parameters<typeof assetUrls.webhookAvatar>) =>
        valueOrThrow(assetUrls.webhookAvatar(...input)),
    profileBadge: (...input: Parameters<typeof assetUrls.profileBadge>) =>
        valueOrThrow(assetUrls.profileBadge(...input)),
    roleIcon: (...input: Parameters<typeof assetUrls.roleIcon>) => valueOrThrow(assetUrls.roleIcon(...input)),
    guildIcon: (...input: Parameters<typeof assetUrls.guildIcon>) => valueOrThrow(assetUrls.guildIcon(...input)),
    guildBanner: (...input: Parameters<typeof assetUrls.guildBanner>) => valueOrThrow(assetUrls.guildBanner(...input)),
    guildSplash: (...input: Parameters<typeof assetUrls.guildSplash>) => valueOrThrow(assetUrls.guildSplash(...input)),
    guildEmbedSplash: (...input: Parameters<typeof assetUrls.guildEmbedSplash>) =>
        valueOrThrow(assetUrls.guildEmbedSplash(...input)),
    emoji: (...input: Parameters<typeof assetUrls.emoji>) => valueOrThrow(assetUrls.emoji(...input)),
    sticker: (...input: Parameters<typeof assetUrls.sticker>) => valueOrThrow(assetUrls.sticker(...input)),
    soundboardSound: (...input: Parameters<typeof assetUrls.soundboardSound>) =>
        valueOrThrow(assetUrls.soundboardSound(...input)),
})

/**
 * Bind the pure asset helpers to validated instance media and static-CDN bases.
 * Throws ConfigurationError when either base is not a valid HTTP or HTTPS base URL without credentials, query or fragment.
 * This keeps the hosted `assets` export stable while preserving its local input
 * validation, including thrown AssetUrlError, for a selected instance
 *
 * @category Builders and formatting
 */
export function createInstanceAssets(media: string, staticCdn: string): AssetHelpers {
    const mediaBase = normalizeInstanceAssetBase(media, "media")
    const staticBase = normalizeInstanceAssetBase(staticCdn, "staticCdn")
    const project = <A extends string | null | undefined>(url: A): A => {
        if (typeof url !== "string") return url
        if (url === mediaOrigin) return mediaBase as A
        if (url.startsWith(mediaOriginPrefix)) return `${mediaBase}${url.slice(mediaOrigin.length)}` as A
        if (url === staticOrigin) return staticBase as A
        if (url.startsWith(staticOriginPrefix)) return `${staticBase}${url.slice(staticOrigin.length)}` as A
        return url
    }
    return Object.freeze({
        userBanner: (...input: Parameters<typeof assets.userBanner>) => project(assets.userBanner(...input)),
        avatar: (...input: Parameters<typeof assets.avatar>) => project(assets.avatar(...input)),
        defaultAvatar: (...input: Parameters<typeof assets.defaultAvatar>) => project(assets.defaultAvatar(...input)),
        displayAvatar: (...input: Parameters<typeof assets.displayAvatar>) => project(assets.displayAvatar(...input)),
        memberAvatar: (...input: Parameters<typeof assets.memberAvatar>) => project(assets.memberAvatar(...input)),
        memberBanner: (...input: Parameters<typeof assets.memberBanner>) => project(assets.memberBanner(...input)),
        displayMemberAvatar: (...input: Parameters<typeof assets.displayMemberAvatar>) =>
            project(assets.displayMemberAvatar(...input)),
        displayMemberBanner: (...input: Parameters<typeof assets.displayMemberBanner>) =>
            project(assets.displayMemberBanner(...input)),
        directMessageIcon: (...input: Parameters<typeof assets.directMessageIcon>) =>
            project(assets.directMessageIcon(...input)),
        webhookAvatar: (...input: Parameters<typeof assets.webhookAvatar>) => project(assets.webhookAvatar(...input)),
        profileBadge: (...input: Parameters<typeof assets.profileBadge>) => project(assets.profileBadge(...input)),
        roleIcon: (...input: Parameters<typeof assets.roleIcon>) => project(assets.roleIcon(...input)),
        guildIcon: (...input: Parameters<typeof assets.guildIcon>) => project(assets.guildIcon(...input)),
        guildBanner: (...input: Parameters<typeof assets.guildBanner>) => project(assets.guildBanner(...input)),
        guildSplash: (...input: Parameters<typeof assets.guildSplash>) => project(assets.guildSplash(...input)),
        guildEmbedSplash: (...input: Parameters<typeof assets.guildEmbedSplash>) =>
            project(assets.guildEmbedSplash(...input)),
        emoji: (...input: Parameters<typeof assets.emoji>) => project(assets.emoji(...input)),
        sticker: (...input: Parameters<typeof assets.sticker>) => project(assets.sticker(...input)),
        soundboardSound: (...input: Parameters<typeof assets.soundboardSound>) =>
            project(assets.soundboardSound(...input)),
    })
}

/**
 * Bind the non-throwing pure asset helpers to validated instance media and static-CDN bases
 *
 * @internal
 */
export function createPureInstanceTryAssets(media: string, staticCdn: string): PureTryAssetHelpers {
    const mediaBase = normalizeInstanceAssetBase(media, "media")
    const staticBase = normalizeInstanceAssetBase(staticCdn, "staticCdn")
    const project = <A extends string | null | undefined>(
        result: PureResult<A, AssetUrlError>,
    ): PureResult<A, AssetUrlError> => {
        if (!result.ok || typeof result.value !== "string") return result
        if (result.value === mediaOrigin) return pureOk(mediaBase as A)
        if (result.value.startsWith(mediaOriginPrefix))
            return pureOk(`${mediaBase}${result.value.slice(mediaOrigin.length)}` as A)
        if (result.value === staticOrigin) return pureOk(staticBase as A)
        if (result.value.startsWith(staticOriginPrefix))
            return pureOk(`${staticBase}${result.value.slice(staticOrigin.length)}` as A)
        return result
    }
    return Object.freeze({
        userBanner: (...input: Parameters<typeof assetUrls.userBanner>) => project(assetUrls.userBanner(...input)),
        avatar: (...input: Parameters<typeof assetUrls.avatar>) => project(assetUrls.avatar(...input)),
        defaultAvatar: (...input: Parameters<typeof assetUrls.defaultAvatar>) =>
            project(assetUrls.defaultAvatar(...input)),
        displayAvatar: (...input: Parameters<typeof assetUrls.displayAvatar>) =>
            project(assetUrls.displayAvatar(...input)),
        memberAvatar: (...input: Parameters<typeof assetUrls.memberAvatar>) =>
            project(assetUrls.memberAvatar(...input)),
        memberBanner: (...input: Parameters<typeof assetUrls.memberBanner>) =>
            project(assetUrls.memberBanner(...input)),
        displayMemberAvatar: (...input: Parameters<typeof assetUrls.displayMemberAvatar>) =>
            project(assetUrls.displayMemberAvatar(...input)),
        displayMemberBanner: (...input: Parameters<typeof assetUrls.displayMemberBanner>) =>
            project(assetUrls.displayMemberBanner(...input)),
        directMessageIcon: (...input: Parameters<typeof assetUrls.directMessageIcon>) =>
            project(assetUrls.directMessageIcon(...input)),
        webhookAvatar: (...input: Parameters<typeof assetUrls.webhookAvatar>) =>
            project(assetUrls.webhookAvatar(...input)),
        profileBadge: (...input: Parameters<typeof assetUrls.profileBadge>) =>
            project(assetUrls.profileBadge(...input)),
        roleIcon: (...input: Parameters<typeof assetUrls.roleIcon>) => project(assetUrls.roleIcon(...input)),
        guildIcon: (...input: Parameters<typeof assetUrls.guildIcon>) => project(assetUrls.guildIcon(...input)),
        guildBanner: (...input: Parameters<typeof assetUrls.guildBanner>) => project(assetUrls.guildBanner(...input)),
        guildSplash: (...input: Parameters<typeof assetUrls.guildSplash>) => project(assetUrls.guildSplash(...input)),
        guildEmbedSplash: (...input: Parameters<typeof assetUrls.guildEmbedSplash>) =>
            project(assetUrls.guildEmbedSplash(...input)),
        emoji: (...input: Parameters<typeof assetUrls.emoji>) => project(assetUrls.emoji(...input)),
        sticker: (...input: Parameters<typeof assetUrls.sticker>) => project(assetUrls.sticker(...input)),
        soundboardSound: (...input: Parameters<typeof assetUrls.soundboardSound>) =>
            project(assetUrls.soundboardSound(...input)),
    })
}
