/**
 * Zero-dependency universal Fluxer core: Constants, permission calculators, pure helpers, builders, Markdown AST parser,
 * adaptive card renderer, message validator and Web Crypto PKCE helpers.
 * Runs in Node.js, Cloudflare Workers, Convex, Deno, Bun and browsers with zero Node built-in, WebSocket, Effect or
 * neverthrow imports
 *
 * @packageDocumentation
 */
import {
    createPureInstanceTryAssets,
    tryAssets as pureTryAssets,
    type AssetUrlError,
    type AssetUrlOptions,
    type ProfileBadgeAssetUrlOptions,
    type StickerAssetUrlOptions,
} from "./assets.js"
import { colors as pureColors, type ColorInput, type RgbColor } from "./colors.js"
import type { GuildEmoji, GuildSticker } from "./expressions.js"
import type { SoundboardSound } from "./soundboard.js"
import { GuildOperationError, type Guild, type GuildMember, type GuildRole } from "./guilds.js"
import {
    format as pureFormat,
    snowflakes as pureSnowflakes,
    type CustomEmojiMarkup,
    type HelperError,
    type Mention,
    type TimestampMarkup,
} from "./helpers.js"
import type { TimestampStyle } from "./internal/timestamp-styles.js"
import { InputValidationFailure, inputValidationFailure } from "./input-validation.js"
import { inputId, record } from "./internal/decode/primitives.js"
import { createPkce, createState, type OAuthPkce } from "./oauth.js"
import {
    computePermissionBits,
    validatePermissionChannels,
    validatePermissionRolesList,
    type PermissionInput,
} from "./permissions.js"
import type { DirectMessageChannel, ProfileBadge, User, UserProfileFields } from "./users.js"
import type { Webhook } from "./webhooks.js"

// ---------------------------------------------------------------------------
// Zero-dependency result union and core wrappers for format, snowflakes and colors
// ---------------------------------------------------------------------------

/**
 * Discriminated result union returned by non-throwing `try*` helpers in the core entry point
 *
 * @category Builders and formatting
 */
export type CoreResult<A, E> =
    | {
          /** Discriminator indicating the helper parsed a valid value */
          readonly ok: true
          /** Parsed output value */
          readonly value: A
      }
    | {
          /** Discriminator indicating input validation failed */
          readonly ok: false
          /** Typed helper failure */
          readonly error: E
      }

/**
 * Pure formatting, escaping and markup parsing helpers exported by the core entry point.
 * Direct methods throw HelperError on invalid input, and try-prefixed parsers return CoreResult
 *
 * @category Builders and formatting
 */
export type CoreFormatHelpers = Readonly<{
    /** Escape Fluxer Markdown control characters so untrusted text renders literally */
    escapeMarkdown(value: string): string
    /** Wrap text in a fenced Markdown code block using a fence longer than any inner backtick run. Text over 1,000 lines becomes several blocks */
    codeBlock(value: string, language?: string): string
    /** Wrap text in an inline Markdown code span that shows backticks, backslashes and spaces as they are. A line break becomes a space, text over 4,096 UTF-8 bytes becomes several spans, and text without a visible character shows two plain backticks */
    inlineCode(value: string): string
    /** Format a nonnegative millisecond duration into a compact readable string such as "1m 30s" */
    duration(ms: number): string
    /** Remove user, role, everyone and here mention tokens from text while preserving channel mentions */
    stripMentions(value: string): string
    /** Build user mention markup `<@id>` from a decimal user ID */
    userMention(id: string): string
    /** Build role mention markup `<@&id>` from a decimal role ID */
    roleMention(id: string): string
    /** Build channel mention markup `<#id>` from a decimal channel ID */
    channelMention(id: string): string
    /** Parse a single user, role or channel mention token, throwing HelperError when invalid */
    parseMention(value: string): Mention
    /** Parse a single user, role or channel mention token, returning CoreResult instead of throwing */
    tryParseMention(value: string): CoreResult<Mention, HelperError>
    /** Format a Date into Fluxer timestamp markup `<t:seconds:style>` */
    timestamp(value: Date, style?: TimestampStyle): string
    /** Parse Fluxer timestamp markup into its Date and style, throwing HelperError when invalid */
    parseTimestamp(value: string): TimestampMarkup
    /** Parse Fluxer timestamp markup into its Date and style, returning CoreResult instead of throwing */
    tryParseTimestamp(value: string): CoreResult<TimestampMarkup, HelperError>
    /** Format custom emoji markup `<:name:id>` or `<a:name:id>` */
    customEmoji(input: CustomEmojiMarkup): string
    /** Parse custom emoji markup, throwing HelperError when invalid */
    parseCustomEmoji(value: string): CustomEmojiMarkup
    /** Parse custom emoji markup, returning CoreResult instead of throwing */
    tryParseCustomEmoji(value: string): CoreResult<CustomEmojiMarkup, HelperError>
}>

/**
 * Pure formatting, escaping and markup parsing helpers with zero external dependencies
 *
 * @category Builders and formatting
 */
export const format: CoreFormatHelpers = pureFormat

/**
 * Pure Fluxer snowflake ID helpers exported by the core entry point.
 * Direct methods throw HelperError on invalid input, and try-prefixed parsers return CoreResult
 *
 * @category Builders and formatting
 */
export type CoreSnowflakeHelpers = Readonly<{
    /**
     * Return true for a decimal string from `"0"` through `"9223372036854775807"`, with no extra leading zeroes.
     * Surrounding whitespace is allowed, as Fluxer trims IDs, and every helper that takes an ID uses the trimmed ID.
     * Returns false immediately for numbers, inner whitespace and invalid strings, without converting through Number or failing
     */
    isValid(value: unknown): value is string
    /** Parse a decimal Fluxer snowflake string into a bigint */
    parse(value: string): bigint
    /** Parse a decimal Fluxer snowflake string into a bigint, returning CoreResult instead of throwing */
    tryParse(value: string): CoreResult<bigint, HelperError>
    /** Extract the UTC creation Date encoded in a Fluxer snowflake ID */
    createdAt(value: string): Date
    /** Extract the UTC creation Date encoded in a Fluxer snowflake ID, returning CoreResult instead of throwing */
    tryCreatedAt(value: string): CoreResult<Date, HelperError>
    /** Compute the smallest Fluxer snowflake ID at or after the given Date */
    boundary(value: Date): string
    /** Compute the zero-based gateway shard index for a guild ID and total shard count */
    shardFor(guildId: string, totalShards: number): number
}>

/**
 * Pure Fluxer snowflake ID helpers with zero external dependencies
 *
 * @category Builders and formatting
 */
export const snowflakes: CoreSnowflakeHelpers = pureSnowflakes

/**
 * Pure 24-bit RGB color conversion helpers exported by the core entry point.
 * Direct methods throw HelperError on invalid input, and tryParse returns CoreResult
 *
 * @category Builders and formatting
 */
export type CoreColorHelpers = Readonly<{
    /** Parse an integer, 6-digit hex string or RGB tuple into a 24-bit color integer */
    parse(value: ColorInput): number
    /** Parse an integer, 6-digit hex string or RGB tuple, returning CoreResult instead of throwing */
    tryParse(value: ColorInput): CoreResult<number, HelperError>
    /** Convert a 24-bit color integer to a lowercase `#rrggbb` hex string */
    toHex(value: number): string
    /** Convert a 24-bit color integer to a frozen `[red, green, blue]` tuple */
    toRgb(value: number): RgbColor
}>

/**
 * Pure 24-bit RGB color conversion helpers with zero external dependencies
 *
 * @category Builders and formatting
 */
export const colors: CoreColorHelpers = pureColors

/**
 * Pure non-throwing asset URL builders exported by the core entry point.
 * Each method mirrors the corresponding method on assets and returns CoreResult instead of throwing AssetUrlError
 *
 * @category Builders and formatting
 */
export type CoreTryAssetHelpers = Readonly<{
    /** Build an account-banner URL from a users.fetchProfile result, returning CoreResult instead of throwing AssetUrlError */
    userBanner(
        profile: Readonly<{
            /** Account identity from users.fetchProfile, used to select the banner's owner */
            user: Pick<User, "id">
            /** Observed banner hash, or null when this profile response does not provide one */
            profile: Pick<UserProfileFields, "banner">
        }>,
        options?: AssetUrlOptions,
    ): CoreResult<string | null, AssetUrlError>
    /** Build the user's custom-avatar URL, or null when avatar is null, returning CoreResult instead of throwing AssetUrlError */
    avatar(user: Pick<User, "id" | "avatar">, options?: AssetUrlOptions): CoreResult<string | null, AssetUrlError>
    /** Build Fluxer's static default-avatar URL from a canonical user ID, returning CoreResult instead of throwing AssetUrlError */
    defaultAvatar(userId: string): CoreResult<string, AssetUrlError>
    /** Build a displayable user avatar URL using the custom avatar or static default, returning CoreResult instead of throwing AssetUrlError */
    displayAvatar(user: Pick<User, "id" | "avatar">, options?: AssetUrlOptions): CoreResult<string, AssetUrlError>
    /** Build the member's community avatar URL, returning CoreResult instead of throwing AssetUrlError */
    memberAvatar(
        member: Pick<GuildMember, "guildId" | "userId" | "avatar">,
        options?: AssetUrlOptions,
    ): CoreResult<string | null | undefined, AssetUrlError>
    /** Build the member's community banner URL, returning CoreResult instead of throwing AssetUrlError */
    memberBanner(
        member: Pick<GuildMember, "guildId" | "userId" | "banner">,
        options?: AssetUrlOptions,
    ): CoreResult<string | null | undefined, AssetUrlError>
    /** Choose a community display avatar URL for a matching user and member, returning CoreResult instead of throwing AssetUrlError */
    displayMemberAvatar(
        user: Pick<User, "id" | "avatar">,
        member: Pick<GuildMember, "guildId" | "userId" | "avatar" | "profileFlags">,
        options?: AssetUrlOptions,
    ): CoreResult<string | undefined, AssetUrlError>
    /** Choose a community display banner URL for a matching profile and member, returning CoreResult instead of throwing AssetUrlError */
    displayMemberBanner(
        profile: Readonly<{
            /** Account identity from users.fetchProfile, used to verify the banner's owner */
            user: Pick<User, "id">
            /** Observed account banner hash, or null when absent or withheld */
            profile: Pick<UserProfileFields, "banner">
        }>,
        member: Pick<GuildMember, "guildId" | "userId" | "banner" | "profileFlags">,
        options?: AssetUrlOptions,
    ): CoreResult<string | null | undefined, AssetUrlError>
    /** Build a group direct-message icon URL, returning CoreResult instead of throwing AssetUrlError */
    directMessageIcon(
        channel: Pick<DirectMessageChannel, "id" | "icon">,
        options?: AssetUrlOptions,
    ): CoreResult<string | null, AssetUrlError>
    /** Build a webhook avatar URL, returning CoreResult instead of throwing AssetUrlError */
    webhookAvatar(
        webhook: Pick<Webhook, "id" | "avatar">,
        options?: AssetUrlOptions,
    ): CoreResult<string | null, AssetUrlError>
    /** Resolve the image URL for a ProfileBadge, returning CoreResult instead of throwing AssetUrlError */
    profileBadge(
        badge: Pick<ProfileBadge, "asset" | "assetUrl" | "smallAsset">,
        options?: ProfileBadgeAssetUrlOptions,
    ): CoreResult<string | null, AssetUrlError>
    /** Build a role icon URL, returning CoreResult instead of throwing AssetUrlError */
    roleIcon(
        role: Pick<GuildRole, "id" | "icon">,
        options?: AssetUrlOptions,
    ): CoreResult<string | null | undefined, AssetUrlError>
    /** Build a community icon URL, returning CoreResult instead of throwing AssetUrlError */
    guildIcon(
        guild: Pick<Guild, "id" | "icon">,
        options?: AssetUrlOptions,
    ): CoreResult<string | null | undefined, AssetUrlError>
    /** Build a community banner URL, returning CoreResult instead of throwing AssetUrlError */
    guildBanner(
        guild: Pick<Guild, "id" | "banner">,
        options?: AssetUrlOptions,
    ): CoreResult<string | null | undefined, AssetUrlError>
    /** Build a community invite-splash URL, returning CoreResult instead of throwing AssetUrlError */
    guildSplash(
        guild: Pick<Guild, "id" | "splash">,
        options?: AssetUrlOptions,
    ): CoreResult<string | null | undefined, AssetUrlError>
    /** Build a community embedded-invite splash URL, returning CoreResult instead of throwing AssetUrlError */
    guildEmbedSplash(
        guild: Pick<Guild, "id" | "embedSplash">,
        options?: AssetUrlOptions,
    ): CoreResult<string | null | undefined, AssetUrlError>
    /** Build a custom-emoji image URL, returning CoreResult instead of throwing AssetUrlError */
    emoji(emoji: Pick<GuildEmoji, "id" | "animated">, options?: AssetUrlOptions): CoreResult<string, AssetUrlError>
    /** Build a custom-sticker URL, returning CoreResult instead of throwing AssetUrlError */
    sticker(
        sticker: Pick<GuildSticker, "id" | "animated">,
        options?: StickerAssetUrlOptions,
    ): CoreResult<string, AssetUrlError>
    /** Build the address of a soundboard sound's audio file, returning CoreResult instead of throwing AssetUrlError */
    soundboardSound(sound: Pick<SoundboardSound, "id">): CoreResult<string, AssetUrlError>
}>

/**
 * Pure non-throwing asset URL builders with zero external dependencies.
 * Each method mirrors assets and reports invalid targets, IDs, hashes or options as a CoreResult failure
 *
 * @category Builders and formatting
 */
export const tryAssets: CoreTryAssetHelpers = pureTryAssets

/**
 * Bind the non-throwing core asset helpers to validated instance media and static-CDN bases.
 * Throws ConfigurationError when either base is not a valid HTTP or HTTPS base URL without credentials, query or fragment.
 * Keeps the hosted `tryAssets` export stable while returning CoreResult instead of throwing AssetUrlError
 *
 * @category Builders and formatting
 */
export function createInstanceTryAssets(media: string, staticCdn: string): CoreTryAssetHelpers {
    return createPureInstanceTryAssets(media, staticCdn)
}

// ---------------------------------------------------------------------------
// Pure permission calculator (zero Effect)
// ---------------------------------------------------------------------------

function validateMemberInput(
    value: unknown,
    guildId: string,
): { readonly userId: string; readonly roleIds: readonly string[] } | undefined {
    if (!record(value) || inputId(value.guildId) !== guildId) return undefined
    const userId = inputId(value.userId)
    const roleInput = value.roleIds
    if (userId === undefined || !Array.isArray(roleInput)) return undefined
    const roleIds: string[] = []
    const seen = new Set<string>()
    for (const item of roleInput) {
        const roleId = inputId(item)
        if (roleId === undefined || roleId === guildId || seen.has(roleId)) return undefined
        seen.add(roleId)
        roleIds.push(roleId)
    }
    return { userId, roleIds }
}

/**
 * Calculate a member's raw community, channel or thread permission bits synchronously without Effect or network access.
 * Uses the exact same Fluxer permission engine, owner override, Administrator expansion, overwrite precedence, thread
 * inheritance and channel-type applicability masks as `client.permissions.calculate`.
 * Throws GuildOperationError with operation permissions.calculate and reason input for malformed, duplicate, missing or
 * cross-community inputs
 *
 * @category Roles and permissions
 */
export function calculatePermissions(input: PermissionInput): bigint {
    const failInput = (failure: InputValidationFailure): never => {
        throw new GuildOperationError({
            operation: "permissions.calculate",
            reason: "input",
            outcome: "notDispatched",
            inputValidation: failure.detail,
        })
    }
    if (!record(input)) return failInput(inputValidationFailure("input", "type", "Permission input must be an object"))
    const guildInput = (input as { readonly guild?: unknown }).guild
    if (!record(guildInput)) {
        return failInput(inputValidationFailure("input.guild", "type", "Permission guild must be an object"))
    }
    const guildId = inputId(guildInput.id)
    if (guildId === undefined) {
        return failInput(
            inputValidationFailure(
                "input.guild.id",
                "format",
                "Permission guild ID must be a decimal string, because JavaScript numbers cannot hold Fluxer IDs exactly",
            ),
        )
    }
    const ownerId = inputId(guildInput.ownerId)
    if (ownerId === undefined) {
        return failInput(
            inputValidationFailure(
                "input.guild.ownerId",
                "format",
                "Permission guild owner ID must be a decimal string, because JavaScript numbers cannot hold Fluxer IDs exactly",
            ),
        )
    }
    const member = validateMemberInput((input as { readonly member?: unknown }).member, guildId)
    if (member === undefined) {
        return failInput(
            inputValidationFailure(
                "input.member",
                "format",
                "Permission member must match the guild and contain a decimal user ID and unique non-default role IDs",
            ),
        )
    }
    const roles = validatePermissionRolesList((input as { readonly roles?: unknown }).roles, guildId, member.roleIds)
    if (roles === undefined) {
        return failInput(
            inputValidationFailure(
                "input.roles[]",
                "format",
                "Permission roles must be unique same-guild roles with unsigned 64-bit permissions and cover the member roles",
            ),
        )
    }
    const channels = validatePermissionChannels(
        (input as { readonly channel?: unknown }).channel,
        (input as { readonly parentChannel?: unknown }).parentChannel,
        guildId,
    )
    if (channels instanceof InputValidationFailure) return failInput(channels)
    return computePermissionBits({
        guildId,
        isOwner: member.userId === ownerId,
        memberUserId: member.userId,
        roleIds: member.roleIds,
        roles,
        channel: channels.channel,
        inThread: channels.inThread,
    })
}

// ---------------------------------------------------------------------------
// Web Crypto OAuth PKCE & state aliases
// ---------------------------------------------------------------------------

/**
 * Generate a random PKCE verifier and its SHA-256 base64url challenge synchronously using Web Crypto randomness.
 * Alias of createPkce for standalone core and edge callers
 *
 * @category OAuth
 */
export function createPkcePair(): OAuthPkce {
    return createPkce()
}

/**
 * Generate an unpredictable 256-bit base64url OAuth state string synchronously using Web Crypto randomness.
 * Alias of createState for standalone core and edge callers
 *
 * @category OAuth
 */
export function createOAuthState(): string {
    return createState()
}

export { createPkce, createState }

// ---------------------------------------------------------------------------
// Pure Fluxer Markdown AST, mention resolver, card renderer and message validator
// ---------------------------------------------------------------------------

export { parseFluxerMarkdown, resolveMentions } from "./internal/markdown.js"
export type {
    FluxerMarkdownBoldNode,
    FluxerMarkdownCodeBlockNode,
    FluxerMarkdownCustomEmojiNode,
    FluxerMarkdownInlineCodeNode,
    FluxerMarkdownItalicNode,
    FluxerMarkdownLinkNode,
    FluxerMarkdownMentionNode,
    FluxerMarkdownNode,
    FluxerMarkdownSpoilerNode,
    FluxerMarkdownStrikethroughNode,
    FluxerMarkdownTextNode,
    FluxerMarkdownTimestampNode,
    FluxerMarkdownUnderlineNode,
    MentionLookup,
    MentionNameSource,
} from "./internal/markdown.js"

export { renderCard, validateMessageInput } from "./internal/cards.js"
export type {
    CardField,
    CardInput,
    MessageValidationCode,
    MessageValidationIssue,
    RenderCardOptions,
    RenderedCard,
    ValidateMessageOptions,
} from "./internal/cards.js"

// ---------------------------------------------------------------------------
// Pure Fluxer constants and domain helpers
// ---------------------------------------------------------------------------

export { Permissions } from "./internal/permissions-constants.js"
export {
    GuildContentWarningLevels,
    GuildDefaultMessageNotifications,
    GuildDisabledOperations,
    GuildExplicitContentFilters,
    GuildFeatures,
    GuildFeatureToggles,
    GuildMemberProfileFlags,
    GuildMfaLevels,
    GuildNsfwLevels,
    GuildOperationError,
    GuildSplashCardAlignments,
    GuildSystemChannelFlags,
    GuildVerificationLevels,
    MemberMentionPreferences,
    guildFeatures,
} from "./guilds.js"
export type {
    BanInput,
    DeletedMessageMember,
    Guild,
    GuildBan,
    GuildContentWarningLevel,
    GuildDefaultMessageNotification,
    GuildDeletion,
    GuildDisabledOperation,
    GuildEdit,
    GuildExplicitContentFilter,
    GuildFeature,
    GuildFeatureHelpers,
    GuildFeaturePatch,
    GuildFeatureToggle,
    GuildListQuery,
    GuildListSummary,
    GuildMember,
    GuildMfaLevel,
    GuildNsfwLevel,
    GuildOperation,
    GuildOperationFailure,
    GuildRole,
    GuildRoleUpdateBulk,
    GuildSplashCardAlignment,
    GuildSystemChannelFlag,
    GuildVanityUrl,
    GuildVanityUrlUsage,
    GuildVerificationLevel,
    MemberEdit,
    MemberMentionPreference,
    SelfAssignableRoleSection,
    SelfAssignableRoleSectionInput,
    MemberProfileEdit,
    MemberQuery,
    MemberReference,
    MemberTimeoutState,
    RoleCreate,
    RoleEdit,
    RoleHoistPosition,
    RolePosition,
    RoleReference,
    TimeoutStateOptions,
    VoiceConnectionReference,
    VoiceDeafenInput,
    VoiceMuteInput,
} from "./guilds.js"

export {
    ChannelFlags,
    ChannelOperationError,
    ChannelType,
    ForumLayout,
    ForumSortOrder,
    ForumTagSettings,
    ThreadAutoArchiveMinutes,
    ThreadMemberFlags,
    groupChannelsByCategory,
    isThreadChannel,
    sortChannels,
} from "./channels.js"
export type {
    ChannelCategoryGroup,
    ChannelOperation,
    ChannelOperationFailure,
    ForumDefaultReaction,
    ForumTag,
    ForumTagSetting,
    GuildAnnouncementChannel,
    GuildAnnouncementThreadChannel,
    GuildCategoryChannel,
    GuildChannel,
    GuildChannelBase,
    GuildChannelType,
    GuildForumChannel,
    GuildForumChannelBase,
    GuildLinkChannel,
    GuildMediaChannel,
    GuildPrivateThreadChannel,
    GuildPublicThreadChannel,
    GuildStageChannel,
    GuildTextChannel,
    GuildTextChannelBase,
    GuildThreadChannel,
    GuildThreadChannelBase,
    GuildUnknownChannel,
    GuildVoiceChannel,
    PermissionOverwrite,
    ThreadMember,
    ThreadMemberFlag,
    ThreadMembership,
    ThreadParentDefaults,
} from "./channels.js"

export { AllowedMentions, MessageFlags, MessageLimits, MessageReferenceTypes, MessageType } from "./messages.js"
export type {
    CrosspostSource,
    CrosspostSourceGuild,
    EditMessageInput,
    EditMessageOptions,
    ForwardMessageInput,
    Message,
    MessageBody,
    MessageCall,
    MessageChannelMention,
    MessageContent,
    MessageContextReference,
    MessageCore,
    MessageField,
    MessageFields,
    MessageFlag,
    MessageInput,
    MessageNonce,
    MessageReactionEmoji,
    MessageReactionSummary,
    MessagePoll,
    PollInput,
    PollVotersQuery,
    MessageReference,
    MessageReferenceType,
    MessageSnapshot,
    MessageSticker,
    MessageUser,
    ReferencedMessage,
    ReplyInput,
    SelectedMessage,
} from "./messages.js"

export { EmbedLimits, EmbedMediaFlags, MessageEmbedTypes } from "./embeds.js"
export type {
    Embed,
    EmbedAuthor,
    EmbedAuthorInput,
    EmbedChild,
    EmbedField,
    EmbedFieldInput,
    EmbedFooter,
    EmbedFooterInput,
    EmbedInput,
    EmbedMedia,
    EmbedMediaFlag,
    EmbedMediaInput,
    EmbedProvider,
    MessageEmbedType,
} from "./embeds.js"

export { MessageAttachmentFlags } from "./attachments.js"
export type {
    Attachment,
    AttachmentBytesInput,
    AttachmentFileInput,
    AttachmentFileSource,
    AttachmentInput,
    AttachmentReference,
    AttachmentStreamInput,
    AttachmentStreamReadResult,
    AttachmentStreamReader,
    AttachmentStreamReaderOptions,
    AttachmentStreamSource,
    AttachmentTransformFormat,
    MessageAttachmentFlag,
    RefreshedAttachmentUrl,
} from "./attachments.js"

export {
    ConnectionTypes,
    ConnectionVisibilityFlags,
    UserAuthenticatorTypes,
    UserFlags,
    UserPremiumTypes,
} from "./users.js"
export type {
    ConnectionType,
    ConnectionVisibilityFlag,
    DirectMessageChannel,
    MutualGuild,
    PendingBulkMessageDeletion,
    ProfileBadge,
    SelfUser,
    User,
    UserAuthenticatorType,
    UserConnection,
    UserFlag,
    UserPremiumType,
    UserProfile,
    UserProfileFields,
} from "./users.js"

export type { ExpressionBase, ExpressionReference, GuildEmoji, GuildSticker } from "./expressions.js"
export type { SoundboardSound } from "./soundboard.js"

export { AuditLogActions, auditLogChanges } from "./audit-logs.js"
export type {
    AuditLogActionType,
    AuditLogChange,
    AuditLogChangeHelpers,
    AuditLogChangeValue,
    AuditLogEntry,
    AuditLogOptions,
    AuditLogOverwriteTarget,
    AuditLogOverwriteTargetOptions,
    AuditLogPermissionDiffDelta,
    AuditLogPermissionDiffResult,
    AuditLogPermissionsDiff,
    AuditLogRoleDiff,
    AuditLogWebhook,
} from "./audit-logs.js"

export { OAuthOperationError, OAuthScopes } from "./oauth.js"
export type {
    OAuthActiveIntrospection,
    OAuthAuthorization,
    OAuthConnection,
    OAuthIdentity,
    OAuthInactiveIntrospection,
    OAuthIntrospection,
    OAuthOperation,
    OAuthOperationFailure,
    OAuthPkce,
    OAuthScope,
    OAuthTokens,
    OAuthUser,
} from "./oauth.js"

export { WebhookOperationError, WebhookType, parseWebhookUrl } from "./webhooks.js"
export type {
    ChannelFollowerWebhook,
    CreatedWebhook,
    IncomingWebhook,
    ParsedWebhookUrl,
    UnknownWebhook,
    Webhook,
    WebhookBase,
    WebhookCreate,
    WebhookCredentials,
    WebhookEdit,
    WebhookForumPostOptions,
    WebhookForwardReference,
    WebhookMessageEdit,
    WebhookMessageInput,
    WebhookMessageOptions,
    WebhookMessageReference,
    WebhookOperation,
    WebhookOperationFailure,
    WebhookReplyReference,
    WebhookSourceChannel,
    WebhookSourceGuild,
    WebhookTokenEdit,
} from "./webhooks.js"

export { StagePrivacyLevel } from "./stages.js"
export type { StageInstance, StagePrivacyLevelValue } from "./stages.js"

export { GatewayCloseCode, GatewayOpcode, IdentifyFlags, MemberListOps } from "./gateway.js"
export type { GatewayCloseCodeValue, GatewayOpcodeValue, IdentifyFlag, MemberListOpsMode } from "./gateway.js"

export { DiscoveryCategories } from "./discovery.js"
export type { DiscoveryCategory } from "./discovery.js"

export { GuildMemberJoinSourceTypes } from "./member-search.js"
export type { GuildMemberJoinSourceType } from "./member-search.js"

export { GiftDurationTypes } from "./gifts.js"
export type { GiftDurationType } from "./gifts.js"

export { calculatePermissionsForRoles } from "./permissions.js"
export type { ChannelPermissions, PermissionInput, PermissionTarget, RolePermissionInput } from "./permissions.js"

export { hierarchy } from "./role-hierarchy.js"
export type {
    HierarchyHelpers,
    RoleHierarchyInput,
    RoleManagementInput,
    RolePartitionInput,
    RolePartitionResult,
} from "./role-hierarchy.js"

export { reactions } from "./reactions.js"
export type {
    ParsedReactionEmoji,
    ReactionEmoji,
    ReactionEmojiInput,
    ReactionHelpers,
    ReactionTarget,
} from "./reactions.js"

export { TimestampStyles } from "./internal/timestamp-styles.js"
export type { TimestampStyle } from "./internal/timestamp-styles.js"
export { HelperError, createInstanceLinks, display, links, permissionBits } from "./helpers.js"
export type {
    ChannelLinkTarget,
    CustomEmojiMarkup,
    DisplayHelpers,
    InstallationLinkOptions,
    LinkHelpers,
    Mention,
    OverwritePatch,
    PermissionBitHelpers,
    PermissionBitInspection,
    PermissionName,
    PermissionOverwriteBits,
    PermissionOverwriteInput,
    TimestampMarkup,
} from "./helpers.js"

export type { ColorInput, RgbColor } from "./colors.js"

export { text } from "./text.js"
export type { TextHelpers, TextSplitOptions, TextTruncateOptions } from "./text.js"

export { AssetFormats, AssetQualities, AssetUrlError, assets, createInstanceAssets } from "./assets.js"
export type {
    AssetFormat,
    AssetHelpers,
    AssetQuality,
    AssetUrlOptions,
    ProfileBadgeAssetUrlOptions,
    StickerAssetUrlOptions,
} from "./assets.js"

export { voiceWaveform } from "./voice-notes.js"
export type { VoiceWaveform, VoiceWaveformOptions } from "./voice-notes.js"

export { EmbedBuilder, MessageBuilder, builders } from "./builders.js"
export type { EmbedFieldOptions, MissingMessageBody } from "./builders.js"

export { ClientClosedError, ConfigurationError, FluxerlyError } from "./errors.js"
export type {
    FluxerlyErrorJson,
    FluxerlyErrorOptions,
    OperationErrorOptions,
    OperationOutcome,
    OperationReason,
} from "./errors.js"

export type {
    ApiErrorCode,
    ApiErrorDetail,
    ApiRefusedRecipient,
    ApiProviderCode,
    ApiValidationCode,
    ApiValidationErrorDetail,
} from "./api-errors.js"

export type { InputValidationConstraint, InputValidationDetail } from "./input-validation.js"

export type {
    InstanceAgePolicy,
    InstanceAgePolicyGeo,
    InstanceAppPublic,
    InstanceAppPublicRegistration,
    InstanceBranding,
    InstanceBuiltInGuildBadge,
    InstanceBuiltInGuildBadgeImages,
    InstanceCaptcha,
    InstanceCommunity,
    InstanceConnectionProvider,
    InstanceDiscoveryGuildBadge,
    InstanceDomainMigration,
    InstanceEndpoints,
    InstanceGif,
    InstanceLegal,
    InstanceLimitFilters,
    InstanceLimitRule,
    InstanceLimits,
    InstanceNotice,
    InstanceOptions,
    InstancePush,
    InstanceRegistration,
    InstanceServices,
    InstanceSetup,
    InstanceSso,
} from "./instance.js"
