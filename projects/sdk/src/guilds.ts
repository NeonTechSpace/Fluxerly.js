import type { RequestOptions, AuditedRequestOptions } from "./client.js"
import type { ClientClosedError } from "./errors.js"
import type { User } from "./users.js"
import { operationErrorFields, operationErrorSettings, operationErrorText, type ApiErrorDetail } from "./api-errors.js"
import { FluxerlyError, type OperationErrorOptions, type OperationOutcome, type OperationReason } from "./errors.js"
import { freezeInputValidationDetail, type InputValidationDetail } from "./input-validation.js"

/** Identity and settings of a Fluxer guild, the community that owns channels, members and roles.
 * Reads and gateway events return frozen copies that do not update as the community changes.
 * Optional settings may be missing. A missing value is not necessarily the default used when creating a community.
 * Check disabledOperations against GuildDisabledOperations to see which operations
 * Fluxer has temporarily turned off for the community. A disabled operation usually fails with reason rejected and
 * apiError.code featureTemporarilyDisabled, while some, such as typing, succeed without any effect
 *
 * @category Guilds and members
 */
export interface Guild {
    /** Decimal guild ID */
    readonly id: string
    /** Current community name */
    readonly name: string
    /** Decimal owner user ID, not a permission decision */
    readonly ownerId: string
    /** Feature names supplied by Fluxer, including unknown future names.
     * ANNOUNCEMENT_CHANNELS_DISABLED is observed here, not writable through GuildEdit.featureToggles
     */
    readonly features: readonly string[]
    /** Icon asset hash, not an image URL. Null means no icon, omission means unavailable */
    readonly icon?: string | null
    /** Banner asset hash, not an image URL. Null means no banner, omission means unavailable */
    readonly banner?: string | null
    /** Banner image width in pixels, with null meaning unavailable or no banner */
    readonly bannerWidth?: number | null
    /** Banner image height in pixels, with null meaning unavailable or no banner */
    readonly bannerHeight?: number | null
    /** Background asset hash for invites. Null means no splash, omission means unavailable */
    readonly splash?: string | null
    /** Invite splash image width in pixels, with null meaning unavailable or no splash */
    readonly splashWidth?: number | null
    /** Invite splash image height in pixels, with null meaning unavailable or no splash */
    readonly splashHeight?: number | null
    /** Background asset hash for embedded invites. Null means no splash, omission means unavailable */
    readonly embedSplash?: string | null
    /** Embedded invite splash image width in pixels, with null meaning unavailable or no embed splash */
    readonly embedSplashWidth?: number | null
    /** Embedded invite splash image height in pixels, with null meaning unavailable or no embed splash */
    readonly embedSplashHeight?: number | null
    /** Invite splash-card alignment, omission means unavailable */
    readonly splashCardAlignment?: GuildSplashCardAlignment
    /** System-message channel ID. Null disables it, omission means unavailable */
    readonly systemChannelId?: string | null
    /** Rules channel ID. Null means none is set, omission means unavailable */
    readonly rulesChannelId?: string | null
    /** Vanity invite code, without the invite host. Null means none is set, omission means unavailable */
    readonly vanityUrlCode?: string | null
    /** System-message suppression flags, omission means unavailable */
    readonly systemChannelFlags?: number
    /** AFK voice-channel ID. Null disables it, omission means unavailable */
    readonly afkChannelId?: string | null
    /** Seconds before Fluxer moves inactive voice participants to the AFK channel, omission means unavailable.
     * Fluxer names it afk_timeout
     */
    readonly afkTimeoutSeconds?: number
    /** Maximum participants in a stage channel while speakers can share video, even if stages are currently disabled.
     * Fluxer sends max_stage_video_channel_users on every full community, omission means unavailable
     */
    readonly maxStageVideoChannelUsers?: number
    /** Default notification level for new members, omission means unavailable */
    readonly defaultMessageNotifications?: GuildDefaultMessageNotification
    /** Required member-verification level, omission means unavailable.
     * The retired level 4 from older instances decodes as High (3), matching Fluxer's legacy normalization.
     * Other values outside 0–3 make the response malformed
     * @see https://github.com/fluxerapp/fluxer/blob/597116a0b4bf3a212789bdebe7f284babc33b445/fluxer_api/src/api/models/Guild.ts
     */
    readonly verificationLevel?: GuildVerificationLevel
    /** Two-factor requirement for moderation permissions, omission means unavailable.
     * While it is GuildMfaLevels.Elevated, Fluxer rejects operations that need Administrator, BanMembers,
     * KickMembers, ManageChannels, ManageGuild, ManageMessages, ManageRoles, ManageThreads, ManageWebhooks or ModerateMembers
     * with HTTP 400 and apiError.code twoFactorRequired, unless the bot owns the community or the account that owns
     * its application has two-factor authentication enabled. The SDK does not know that account's enrolment,
     * so an elevated level signals a possible rejection rather than a certain one
     */
    readonly mfaLevel?: GuildMfaLevel
    /** Whether Fluxer marks the community as adult content, omission means unavailable */
    readonly nsfw?: boolean
    /** Fluxer's older age-restriction level, which Fluxer derives from nsfw, omission means unavailable.
     * The retired levels 1 and 2 decode as AgeRestricted (3) and Safe (0), matching Fluxer's legacy normalization.
     * Other values make the response malformed
     * @see https://github.com/fluxerapp/fluxer/blob/a53b83280dd9b1d233504110477bef3e9e721511/fluxer_common/js/fluxer-constants/src/GuildConstants.ts
     */
    readonly nsfwLevel?: GuildNsfwLevel
    /** Whether Fluxer displays a community-wide content warning, omission means unavailable */
    readonly contentWarningLevel?: GuildContentWarningLevel
    /** Custom community-wide warning text. Null restores Fluxer's localized default, omission means unavailable */
    readonly contentWarningText?: string | null
    /** Explicit-media filtering level, omission means unavailable */
    readonly explicitContentFilter?: GuildExplicitContentFilter
    /** ISO 8601 historical-message cutoff. Null disables history for members without Read Message History */
    readonly messageHistoryCutoff?: string | null
    /** Decimal IDs of the custom badges assigned to the community, omission means unavailable.
     * Read their names and images with client.instance.fetchBadges
     */
    readonly badgeIds?: readonly string[]
    /** Ordered role choices when supplied by the server, including empty sections left by deleted roles */
    readonly selfAssignableRoleSections?: readonly SelfAssignableRoleSection[]
    /** Bitfield of community operations temporarily disabled by Fluxer, omission means unavailable.
     * Test individual bits with GuildDisabledOperations. Unrecognized non-negative 32-bit bits are preserved.
     * Fluxer names it disabled_operations
     */
    readonly disabledOperations?: number
}

/**
 * Bit flags for Guild.disabledOperations, indicating community operations Fluxer has temporarily turned off
 *
 * @category Guilds and members
 */
export const GuildDisabledOperations: Readonly<{
    /** Push notifications are disabled for this community (1 << 0) */
    PushNotifications: 1
    /** Mentioning everyone or here is disabled for this community (1 << 1) */
    EveryoneMentions: 2
    /** Typing indicators are disabled for this community (1 << 2) */
    TypingEvents: 4
    /** Creating or using instant invites is disabled for this community (1 << 3) */
    InstantInvites: 8
    /** Sending messages is disabled for this community (1 << 4) */
    SendMessage: 16
    /** Adding or removing reactions is disabled for this community (1 << 5) */
    Reactions: 32
    /** Member list updates are disabled for this community (1 << 6) */
    MemberListUpdates: 64
    /** Polls are disabled for this community */
    Polls: 128
}> = /* @__PURE__ */ Object.freeze({
    PushNotifications: 1,
    EveryoneMentions: 2,
    TypingEvents: 4,
    InstantInvites: 8,
    SendMessage: 16,
    Reactions: 32,
    MemberListUpdates: 64,
    Polls: 128,
})

/**
 * One named disabled-operation bit from GuildDisabledOperations
 *
 * @category Guilds and members
 */
export type GuildDisabledOperation = (typeof GuildDisabledOperations)[keyof typeof GuildDisabledOperations]

/** Gateway notification that a community is no longer visible to this client
 *
 * This can describe temporary unavailability rather than community deletion or removal of the bot.
 * The `unavailable` field is true when Fluxer temporarily withholds the community and false when its field is absent.
 * The `unavailableHidden` field is true when Fluxer marks that unavailable community hidden and false when its field is absent
 *
 * @category Events and collectors
 */
export interface GuildDeletion {
    /** Decimal guild ID */
    readonly id: string
    /** Whether Fluxer reports a temporary unavailable placeholder */
    readonly unavailable: boolean
    /** Whether Fluxer reports that temporary placeholder as hidden */
    readonly unavailableHidden: boolean
}

/**
 * Suppress selected automatic messages in a community's system channel through GuildEdit.systemChannelFlags
 *
 * @category Guilds and members
 */
export const GuildSystemChannelFlags: Readonly<{
    /** Hide automatic member-join notifications */
    SuppressJoinNotifications: 1
}> = /* @__PURE__ */ Object.freeze({
    SuppressJoinNotifications: 1,
})

/**
 * One known system-channel flag bit. A flags value of zero clears every currently supported suppression
 *
 * @category Guilds and members
 */
export type GuildSystemChannelFlag = (typeof GuildSystemChannelFlags)[keyof typeof GuildSystemChannelFlags]

/** Set the initial notification preference for new community members through GuildEdit.defaultMessageNotifications.
 * Existing members can keep their own notification preferences
 *
 * @category Guilds and members
 */
export const GuildDefaultMessageNotifications: Readonly<{
    /** Notify for all messages by default */
    AllMessages: 0
    /** Notify only when mentioned by default */
    OnlyMentions: 1
}> = /* @__PURE__ */ Object.freeze({
    AllMessages: 0,
    OnlyMentions: 1,
})

/**
 * One Fluxer default-notification level
 *
 * @category Guilds and members
 */
export type GuildDefaultMessageNotification =
    (typeof GuildDefaultMessageNotifications)[keyof typeof GuildDefaultMessageNotifications]

/** Values for the verification policy required before members can participate in a community.
 * Use GuildEdit.verificationLevel to request a level. Fluxer enforces the account requirements for each level.
 * Fluxer's verification check exempts the community owner, bots and members with assigned roles.
 * Discoverable communities enforce at least Low even when the stored setting is None.
 * These describe the verification check only, not all requirements for sending messages or joining voice
 * @see https://github.com/fluxerapp/fluxer/blob/597116a0b4bf3a212789bdebe7f284babc33b445/fluxer_api/src/api/utils/GuildVerificationUtils.ts
 *
 * @category Guilds and members
 */
export const GuildVerificationLevels: Readonly<{
    /** No community-level verification requirement, except that discoverable communities still enforce Low */
    None: 0
    /** Require a verified account for members who are not exempt. By default that is a verified email address on
     * instances that send email. Fluxer also counts as verified single sign-on accounts, accounts with a password or
     * passkey on instances that use usernames, and accounts with an email address and a password or passkey on instances
     * that send no email or verify by password instead of email
     */
    Low: 1
    /** Require Low and an account at least five minutes old */
    Medium: 2
    /** Require Medium and, when join time is available, at least ten minutes of community membership */
    High: 3
}> = /* @__PURE__ */ Object.freeze({
    None: 0,
    Low: 1,
    Medium: 2,
    High: 3,
})

/**
 * One Fluxer member-verification level
 *
 * @category Guilds and members
 */
export type GuildVerificationLevel = (typeof GuildVerificationLevels)[keyof typeof GuildVerificationLevels]

/** Values of Guild.mfaLevel, the community's two-factor requirement for moderation permissions.
 * Only the community owner can change it in Fluxer, and GuildEdit does not change it.
 * The owner is exempt, and a bot follows the two-factor enrolment of the account that owns its application
 * @see https://github.com/fluxerapp/fluxer/blob/a53b83280dd9b1d233504110477bef3e9e721511/fluxer_common/js/fluxer-constants/src/GuildConstants.ts
 *
 * @category Guilds and members
 */
export const GuildMfaLevels: Readonly<{
    /** No two-factor requirement for moderation permissions */
    None: 0
    /** Moderation permissions work only for the owner and for callers with two-factor authentication enabled.
     * Other callers receive apiError.code twoFactorRequired
     */
    Elevated: 1
}> = /* @__PURE__ */ Object.freeze({
    None: 0,
    Elevated: 1,
})

/**
 * One Fluxer community two-factor requirement level
 *
 * @category Guilds and members
 */
export type GuildMfaLevel = (typeof GuildMfaLevels)[keyof typeof GuildMfaLevels]

/** Values of Guild.nsfwLevel, Fluxer's older age-restriction level for a community.
 * Fluxer derives it from Guild.nsfw, so read nsfw for the current setting
 *
 * @category Guilds and members
 */
export const GuildNsfwLevels: Readonly<{
    /** The community is not marked as adult content */
    Safe: 0
    /** The community is marked as adult content */
    AgeRestricted: 3
}> = /* @__PURE__ */ Object.freeze({
    Safe: 0,
    AgeRestricted: 3,
})

/**
 * One Fluxer community age-restriction level
 *
 * @category Guilds and members
 */
export type GuildNsfwLevel = (typeof GuildNsfwLevels)[keyof typeof GuildNsfwLevels]

/**
 * Choose whose uploaded media Fluxer filters for explicit content through GuildEdit.explicitContentFilter
 *
 * @category Guilds and members
 */
export const GuildExplicitContentFilters: Readonly<{
    /** Do not enable this filtering policy */
    Disabled: 0
    /** Apply filtering to members without assigned roles */
    MembersWithoutRoles: 1
    /** Apply filtering to all members */
    AllMembers: 2
}> = /* @__PURE__ */ Object.freeze({
    Disabled: 0,
    MembersWithoutRoles: 1,
    AllMembers: 2,
})

/**
 * One Fluxer explicit-media filtering level
 *
 * @category Guilds and members
 */
export type GuildExplicitContentFilter = (typeof GuildExplicitContentFilters)[keyof typeof GuildExplicitContentFilters]

/**
 * Choose the community-wide warning policy through GuildEdit.contentWarningLevel
 *
 * @category Guilds and members
 */
export const GuildContentWarningLevels: Readonly<{
    /** Use the inherited warning policy */
    Inherit: 0
    /** Request a community-wide content warning */
    ContentWarning: 1
}> = /* @__PURE__ */ Object.freeze({
    Inherit: 0,
    ContentWarning: 1,
})

/**
 * One Fluxer community-wide content-warning level
 *
 * @category Guilds and members
 */
export type GuildContentWarningLevel = (typeof GuildContentWarningLevels)[keyof typeof GuildContentWarningLevels]

/**
 * Position the card over the invite splash image through GuildEdit.splashCardAlignment
 *
 * @category Guilds and members
 */
export const GuildSplashCardAlignments: Readonly<{
    /** Center the invitation card over its background image */
    Center: 0
    /** Place the invitation card on the left side of its background image */
    Left: 1
    /** Place the invitation card on the right side of its background image */
    Right: 2
}> = /* @__PURE__ */ Object.freeze({
    Center: 0,
    Left: 1,
    Right: 2,
})

/**
 * One Fluxer invite splash-card alignment
 *
 * @category Guilds and members
 */
export type GuildSplashCardAlignment = (typeof GuildSplashCardAlignments)[keyof typeof GuildSplashCardAlignments]

/** Optional community behaviors that a bot with ManageGuild can replace through GuildEdit.featureToggles.
 * Supply the complete desired set, not just toggles to add. Cloning must be enabled on the source community
 *
 * @category Guilds and members
 */
export const GuildFeatureToggles: Readonly<{
    /** Disable community invitations */
    InvitesDisabled: "INVITES_DISABLED"
    /** Permit flexible text-channel names. Disabling this can sanitize existing channel names */
    TextChannelFlexibleNames: "TEXT_CHANNEL_FLEXIBLE_NAMES"
    /** Display the community banner in a separate section below the community header in the Fluxer app */
    DetachedBanner: "DETACHED_BANNER"
    /** Allow eligible callers to clone this community's emoji into another community */
    CloneEmojiEnabled: "CLONE_EMOJI_ENABLED"
    /** Allow eligible callers to clone this community's stickers into another community */
    CloneStickerEnabled: "CLONE_STICKER_ENABLED"
    /** Hide the community owner's crown indicator */
    HideOwnerCrown: "HIDE_OWNER_CROWN"
    /** Let people visit the community without joining it. Fluxer enables this for new communities */
    VisitsEnabled: "VISITS_ENABLED"
    /** Allow members to choose configured roles */
    SelfAssignableRolesEnabled: "SELF_ASSIGNABLE_ROLES_ENABLED"
    /** Disable direct messages between community members who do not already have a direct message or friendship */
    MemberDmsDisabled: "MEMBER_DMS_DISABLED"
}> = /* @__PURE__ */ Object.freeze({
    InvitesDisabled: "INVITES_DISABLED",
    TextChannelFlexibleNames: "TEXT_CHANNEL_FLEXIBLE_NAMES",
    DetachedBanner: "DETACHED_BANNER",
    CloneEmojiEnabled: "CLONE_EMOJI_ENABLED",
    CloneStickerEnabled: "CLONE_STICKER_ENABLED",
    HideOwnerCrown: "HIDE_OWNER_CROWN",
    VisitsEnabled: "VISITS_ENABLED",
    SelfAssignableRolesEnabled: "SELF_ASSIGNABLE_ROLES_ENABLED",
    MemberDmsDisabled: "MEMBER_DMS_DISABLED",
})

/**
 * One community feature that a bot can include in GuildEdit.featureToggles
 *
 * @category Guilds and members
 */
export type GuildFeatureToggle = (typeof GuildFeatureToggles)[keyof typeof GuildFeatureToggles]

/** All known community feature flags that can appear in Guild.features.
 * Only the subset in GuildFeatureToggles can be toggled through GuildEdit.featureToggles
 *
 * @category Guilds and members
 */
export const GuildFeatures: Readonly<{
    /** Community can upload an animated icon */
    AnimatedIcon: "ANIMATED_ICON"
    /** Community can upload an animated banner */
    AnimatedBanner: "ANIMATED_BANNER"
    /** Community voice channels support up to 128 kilobits per second audio bitrate */
    AudioBitrate128Kbps: "AUDIO_BITRATE_128_KBPS"
    /** Community voice channels support up to 256 kilobits per second audio bitrate */
    AudioBitrate256Kbps: "AUDIO_BITRATE_256_KBPS"
    /** Community voice channels support up to 384 kilobits per second audio bitrate */
    AudioBitrate384Kbps: "AUDIO_BITRATE_384_KBPS"
    /** Community can set a custom banner */
    Banner: "BANNER"
    /** Deprecated flag disabling custom emoji cloning from this community */
    CloneEmojiDisabled: "CLONE_EMOJI_DISABLED"
    /** Community allows cloning its custom emoji into other communities */
    CloneEmojiEnabled: "CLONE_EMOJI_ENABLED"
    /** Deprecated flag disabling custom sticker cloning from this community */
    CloneStickerDisabled: "CLONE_STICKER_DISABLED"
    /** Community allows cloning its custom stickers into other communities */
    CloneStickerEnabled: "CLONE_STICKER_ENABLED"
    /** Community displays its banner detached below the header */
    DetachedBanner: "DETACHED_BANNER"
    /** Community can set an invite splash image */
    InviteSplash: "INVITE_SPLASH"
    /** Community invitations are temporarily disabled */
    InvitesDisabled: "INVITES_DISABLED"
    /** Fluxer detected an active raid in this community */
    RaidDetected: "RAID_DETECTED"
    /** Community allows flexible text-channel names */
    TextChannelFlexibleNames: "TEXT_CHANNEL_FLEXIBLE_NAMES"
    /** Community hides the owner crown indicator */
    HideOwnerCrown: "HIDE_OWNER_CROWN"
    /** Community has an increased custom emoji limit */
    MoreEmoji: "MORE_EMOJI"
    /** Community has an increased custom sticker limit */
    MoreStickers: "MORE_STICKERS"
    /** Community has an increased soundboard sound limit */
    MoreSoundboard: "MORE_SOUNDBOARD"
    /** Community has at least one soundboard sound. Fluxer sets it with the first sound and removes it with the last */
    Soundboard: "SOUNDBOARD"
    /** Community has no custom emoji count limit */
    UnlimitedEmoji: "UNLIMITED_EMOJI"
    /** Community has no custom sticker count limit */
    UnlimitedStickers: "UNLIMITED_STICKERS"
    /** Community permits queued CDN purging when deleting expressions */
    ExpressionPurgeAllowed: "EXPRESSION_PURGE_ALLOWED"
    /** Community can set a custom vanity invite URL */
    VanityUrl: "VANITY_URL"
    /** Community is listed in discovery */
    Discoverable: "DISCOVERABLE"
    /** Community is partnered with Fluxer */
    Partnered: "PARTNERED"
    /** Community is verified by Fluxer */
    Verified: "VERIFIED"
    /** Community has access to VIP voice regions */
    VipVoice: "VIP_VOICE"
    /** Community supports end-to-end encrypted voice */
    VoiceE2ee: "VOICE_E2EE"
    /** Fluxer starts this community's empty voice and stage channels on its new voice system, except peer-to-peer voice
     * channels. A bot joins them with fluxerVoice set to true. Other joins fail with VOICE_E2EE_REQUIRED
     */
    FluxerVoice: "FLUXER_VOICE"
    /** Community is temporarily unavailable to everyone */
    UnavailableForEveryone: "UNAVAILABLE_FOR_EVERYONE"
    /** Community is temporarily unavailable to everyone except staff */
    UnavailableForEveryoneButStaff: "UNAVAILABLE_FOR_EVERYONE_BUT_STAFF"
    /** Community is hidden while unavailable */
    UnavailableHidden: "UNAVAILABLE_HIDDEN"
    /** Community holds the Visionary feature */
    Visionary: "VISIONARY"
    /** Community bypasses the default large-community threshold */
    LargeGuildOverride: "LARGE_GUILD_OVERRIDE"
    /** Community is marked as a very large community */
    VeryLargeGuild: "VERY_LARGE_GUILD"
    /** Community cannot create or convert announcement channels */
    AnnouncementChannelsDisabled: "ANNOUNCEMENT_CHANNELS_DISABLED"
    /** Community allows visiting without joining */
    VisitsEnabled: "VISITS_ENABLED"
    /** @deprecated This feature flag has no effect. Creating polls still requires SendPolls */
    Polls: "POLLS"
    /** Self-assignable roles are available */
    SelfAssignableRoles: "SELF_ASSIGNABLE_ROLES"
    /** Allow members to choose configured roles */
    SelfAssignableRolesEnabled: "SELF_ASSIGNABLE_ROLES_ENABLED"
    /** Community disables direct messages between non-friend members */
    MemberDmsDisabled: "MEMBER_DMS_DISABLED"
    /** Community expects planned join waves */
    PlannedJoinWaves: "PLANNED_JOIN_WAVES"
    /** Stage channels are available unless StageChannelsDisabled is present
     * @deprecated This community flag has no effect
     */
    StageChannels: "STAGE_CHANNELS"
    /** Instance staff disabled stage channels for this community. Stage operations fail with stageChannelsUnavailable */
    StageChannelsDisabled: "STAGE_CHANNELS_DISABLED"
}> = /* @__PURE__ */ Object.freeze({
    AnimatedIcon: "ANIMATED_ICON",
    AnimatedBanner: "ANIMATED_BANNER",
    AudioBitrate128Kbps: "AUDIO_BITRATE_128_KBPS",
    AudioBitrate256Kbps: "AUDIO_BITRATE_256_KBPS",
    AudioBitrate384Kbps: "AUDIO_BITRATE_384_KBPS",
    Banner: "BANNER",
    CloneEmojiDisabled: "CLONE_EMOJI_DISABLED",
    CloneEmojiEnabled: "CLONE_EMOJI_ENABLED",
    CloneStickerDisabled: "CLONE_STICKER_DISABLED",
    CloneStickerEnabled: "CLONE_STICKER_ENABLED",
    DetachedBanner: "DETACHED_BANNER",
    InviteSplash: "INVITE_SPLASH",
    InvitesDisabled: "INVITES_DISABLED",
    RaidDetected: "RAID_DETECTED",
    TextChannelFlexibleNames: "TEXT_CHANNEL_FLEXIBLE_NAMES",
    HideOwnerCrown: "HIDE_OWNER_CROWN",
    MoreEmoji: "MORE_EMOJI",
    MoreStickers: "MORE_STICKERS",
    MoreSoundboard: "MORE_SOUNDBOARD",
    Soundboard: "SOUNDBOARD",
    UnlimitedEmoji: "UNLIMITED_EMOJI",
    UnlimitedStickers: "UNLIMITED_STICKERS",
    ExpressionPurgeAllowed: "EXPRESSION_PURGE_ALLOWED",
    VanityUrl: "VANITY_URL",
    Discoverable: "DISCOVERABLE",
    Partnered: "PARTNERED",
    Verified: "VERIFIED",
    VipVoice: "VIP_VOICE",
    VoiceE2ee: "VOICE_E2EE",
    FluxerVoice: "FLUXER_VOICE",
    UnavailableForEveryone: "UNAVAILABLE_FOR_EVERYONE",
    UnavailableForEveryoneButStaff: "UNAVAILABLE_FOR_EVERYONE_BUT_STAFF",
    UnavailableHidden: "UNAVAILABLE_HIDDEN",
    Visionary: "VISIONARY",
    LargeGuildOverride: "LARGE_GUILD_OVERRIDE",
    VeryLargeGuild: "VERY_LARGE_GUILD",
    AnnouncementChannelsDisabled: "ANNOUNCEMENT_CHANNELS_DISABLED",
    VisitsEnabled: "VISITS_ENABLED",
    Polls: "POLLS",
    SelfAssignableRoles: "SELF_ASSIGNABLE_ROLES",
    SelfAssignableRolesEnabled: "SELF_ASSIGNABLE_ROLES_ENABLED",
    MemberDmsDisabled: "MEMBER_DMS_DISABLED",
    PlannedJoinWaves: "PLANNED_JOIN_WAVES",
    StageChannels: "STAGE_CHANNELS",
    StageChannelsDisabled: "STAGE_CHANNELS_DISABLED",
})

/** One known community feature flag from GuildFeatures
 *
 * @category Guilds and members
 */
export type GuildFeature = (typeof GuildFeatures)[keyof typeof GuildFeatures]

/** Options for leaving a community with guilds.leave
 *
 * @category Options
 */
export interface GuildLeaveOptions extends RequestOptions {
    /** Whether to also schedule deletion of the bot's authored messages in the community, default false */
    readonly deleteMessages?: boolean
}

/** The community's current custom invitation code and shareable URL, or null fields when no custom code is set.
 * This is distinct from individually created channel invites. The SDK does not retain this frozen result or verify
 * that a later join can succeed
 *
 * @category Guilds and members
 */
export interface GuildVanityUrl {
    /** Lowercase custom code, or null when removed. Share only with intended recipients */
    readonly code: string | null
    /** Invite URL built from the selected instance's discovered invite base, or null without a code. Never included in
     * SDK diagnostics
     */
    readonly url: string | null
}

/** Custom invitation details with a use count returned by guilds.fetchVanityUrl.
 * The guilds.editVanityUrl method returns GuildVanityUrl without a hidden follow-up count read.
 * The observed count can change immediately after the request
 *
 * @category Guilds and members
 */
export interface GuildVanityUrlUsage extends GuildVanityUrl {
    /** Observed nonnegative use count, not retained or inferred by editVanityUrl */
    readonly uses: number
}

/**
 * Change an existing community's settings through the bot client
 *
 * Omitted properties remain unchanged and null clears the applicable setting. Fluxer requires ManageGuild and can
 * reject feature-gated assets, invalid channel types, content, discoverability or historical-cutoff values after local
 * validation. Each image is base64 image data, alone or after a data URI header such as `data:image/png;base64`, since
 * Fluxer reads the text after the first comma and detects the format from the decoded bytes. Base64 with nonzero bits
 * before its = padding fails with reason input before sending, as Fluxer refuses it.
 * The encoded JSON body, including the images, may hold up to 56,972,632 bytes, the most Fluxer accepts for
 * this route, so each of the four images can be as large as Fluxer allows, 10 MiB by default. A larger body fails with
 * reason input before sending, and the body also counts against rest.queuedJsonMaxBytes, 64 MiB by default, while it
 * waits. This does not create,
 * delete, transfer ownership of, or change MFA requirements for a community
 *
 * @example
 * ```ts
 * import { GuildDefaultMessageNotifications, type Client } from "@neontechspace/fluxerly"
 *
 * export function guildSettingsExample(client: Client, guildId: string) {
 *     return client.guilds.edit(guildId, {
 *         defaultMessageNotifications: GuildDefaultMessageNotifications.OnlyMentions,
 *     })
 * }
 * export function inspectCustomInvite(client: Client, guildId: string) {
 *     return client.guilds.fetchVanityUrl(guildId)
 * }
 * export function setCustomInvite(client: Client, guildId: string, code: string) {
 *     return client.guilds.editVanityUrl(guildId, code)
 * }
 * export function removeCustomInvite(client: Client, guildId: string) {
 *     return client.guilds.editVanityUrl(guildId, null)
 * }
 * ```
 *
 * @category Guilds and members
 */
export interface GuildEdit {
    /** Community name, 1–100 UTF-16 code units after U+000C and U+202E removal and surrounding-whitespace trimming.
     * Normalization is validation-only, and the original string is sent unchanged
     */
    readonly name?: string
    /** Base64 image data or data URI for the community icon, or null or an empty string to clear it */
    readonly icon?: string | null
    /** Base64 image data or data URI for the community banner, or null or an empty string to clear it */
    readonly banner?: string | null
    /** Base64 image data or data URI for the invite splash, or null or an empty string to clear it */
    readonly splash?: string | null
    /** Base64 image data or data URI for the embedded-invite splash, or null or an empty string to clear it */
    readonly embedSplash?: string | null
    /** System-message channel ID, or null or an empty string to disable system messages, as Fluxer reads an empty
     * string as null here
     */
    readonly systemChannelId?: string | null
    /** Bitwise combination of GuildSystemChannelFlags. Zero clears all supported suppression flags */
    readonly systemChannelFlags?: number
    /** AFK voice-channel ID, or null or an empty string to disable automatic AFK moves, as Fluxer reads an empty string
     * as null here
     */
    readonly afkChannelId?: string | null
    /** Integer AFK timeout in seconds from 60 through 3600 */
    readonly afkTimeoutSeconds?: number
    /** Default notification level for new members */
    readonly defaultMessageNotifications?: GuildDefaultMessageNotification
    /** Verification required before members can participate, from None (0) through High (3).
     * The retired phone-verification level 4 fails locally instead of being mapped to High
     */
    readonly verificationLevel?: GuildVerificationLevel
    /** Mark or unmark the community as adult content */
    readonly nsfw?: boolean
    /** Whether Fluxer displays a community-wide content warning before entry */
    readonly contentWarningLevel?: GuildContentWarningLevel
    /** Warning text with 0–200 raw UTF-16 code units, or null to restore Fluxer's localized default.
     * Fluxer trims the text and stores an empty or blank text as null, so it also restores the default.
     * No text normalization is applied before validation
     */
    readonly contentWarningText?: string | null
    /** Explicit-media filtering level */
    readonly explicitContentFilter?: GuildExplicitContentFilter
    /** Invite splash-card alignment */
    readonly splashCardAlignment?: GuildSplashCardAlignment
    /**
     * Complete desired set of bot-toggleable features, replacing every prior toggle in GuildFeatureToggles.
     * Entries are copied by index when the operation starts.
     * Include CloneEmojiEnabled and CloneStickerEnabled to allow cloning from this community. Omitting them disables
     * that permission. Keep them in the list when changing another toggle if cloning should remain enabled.
     * Fluxer enables VisitsEnabled for new communities, so include it to keep visits on. Omitting it turns visits off
     * and ends current visits.
     * Deprecated CLONE_EMOJI_DISABLED and CLONE_STICKER_DISABLED values are rejected, not inverted or translated.
     * Fluxer preserves its managed, unknown and deprecated observed features. Disabling TextChannelFlexibleNames
     * makes Fluxer sanitize existing channel names, an external side effect that is not rolled back if the response
     * is lost. The SDK conservatively invalidates retained community-channel observations when this list disables that toggle
     */
    readonly featureToggles?: readonly GuildFeatureToggle[]
    /**
     * ISO 8601 cutoff for members without Read Message History, or null or an empty string to disable their historical
     * access, as Fluxer reads an empty string as null here.
     * The value needs seconds and a Z or ±hh:mm offset and may have any fraction. Fluxer accepts Z and ±hh:mm offsets
     * with hours 00 to 23 directly, so only an end-of-day `24:00:00` value is converted to the same instant in UTC with
     * a Z suffix, keeping its fraction digits. Any other Z or ±hh:mm value is sent unchanged.
     * Other forms and impossible calendar dates are rejected before dispatch.
     * Fluxer rejects timestamps before community creation or in the future
     */
    readonly messageHistoryCutoff?: string | null
}

/** Address one user's membership in one community for member reads and changes.
 * The same account can have different nicknames, roles and moderation state in different communities.
 * This contains IDs only and does not retain a client or fetch the membership
 *
 * @category Guilds and members
 */
export interface MemberReference {
    /** Decimal guild ID */
    readonly guildId: string
    /** Decimal user ID */
    readonly userId: string
}

/**
 * Identifies one member and, optionally, one of that member's active voice connections
 *
 * @category Guilds and members
 */
export interface VoiceConnectionReference extends MemberReference {
    /** Connection ID from a voice-state observation, 1–32 UTF-16 code units after U+000C and U+202E removal
     * and surrounding-whitespace trimming. The original string is sent unchanged. Omit it, or send an empty string,
     * which Fluxer reads as null, to target every active connection for this member
     */
    readonly connectionId?: string
}

/**
 * The community mute state to set for a member, whether or not they are connected to voice
 *
 * @category Guilds and members
 */
export interface VoiceMuteInput {
    /** True to community-mute the member, false to remove the community mute */
    readonly muted: boolean
}

/**
 * The community deafen state to set for a member, whether or not they are connected to voice
 *
 * @category Guilds and members
 */
export interface VoiceDeafenInput {
    /** True to community-deafen the member, false to remove the community deafen */
    readonly deafened: boolean
}

/** A user's membership in one community, including assigned roles, community-profile settings and available moderation state.
 * This frozen snapshot comes from REST, member-add/update events, or the member Fluxer attaches to message, reaction, typing
 * and voice-state events. It does not update in place or calculate
 * permissions. Account identity and community-specific customization are distinct
 *
 * @category Guilds and members
 */
export interface GuildMember extends MemberReference {
    /** ISO 8601 timeout expiry, null when cleared, omitted when unavailable. A past timestamp is not an active timeout */
    readonly communicationDisabledUntil?: string | null
    /** Account username */
    readonly username: string
    /** Omitted upstream bot flags mean false. Fluxer sends it as user.bot */
    readonly isBot: boolean
    /** The member's public account, as Fluxer sent it with this membership, including the account display name and avatar.
     * Omitted when Fluxer sent only part of the account, such as the ID and username. The account display name and
     * avatar can differ from nickname and avatar, which belong to this community
     */
    readonly user?: User
    /** Roles assigned to this member. The implicit everyone role is not listed and grants are not expanded here.
     * Fluxer names it roles
     */
    readonly roleIds: readonly string[]
    /** ISO 8601 community join timestamp */
    readonly joinedAt: string
    /** Community-specific display name. Null means no nickname, omission means unavailable. Fluxer names it nick */
    readonly nickname?: string | null
    /** Community avatar hash, preserving absent versus null */
    readonly avatar?: string | null
    /** Community banner hash, preserving absent versus null */
    readonly banner?: string | null
    /** Community-profile RGB accent color, preserving absent versus null */
    readonly accentColor?: number | null
    /** Community-profile bitfield supplied by Fluxer, preserving absent versus null */
    readonly profileFlags?: number | null
    /** Community reply-mention preference, preserving absent versus null. Also absent when Fluxer sends a value this
     * SDK version does not know, so a new preference never fails the read
     */
    readonly mentionFlags?: MemberMentionPreference | null
    /** Whether Fluxer reports this member as community-muted, omitted when the returned member data excludes voice flags.
     * An active timeout also reports true, so check communicationDisabledUntil to tell the two apart. Fluxer sends no
     * update when a timeout runs out, so a cached member can still report true afterwards. Fluxer names it mute
     */
    readonly isMuted?: boolean
    /** Whether Fluxer reports this member as community-deafened, omitted when the returned member data excludes voice flags.
     * Fluxer names it deaf
     */
    readonly isDeafened?: boolean
}

/**
 * The author's community membership as Fluxer attached it to a message deletion, with the account fields left out.
 * Fluxer removes the member's user from it, so it has no username or bot flag, and the SDK takes the community from
 * the deletion's guildId and the account from its authorId.
 * It is a frozen observation read from the community's state when Fluxer dispatched the deletion. It is neither a
 * complete GuildMember nor written to the member cache, so it never refreshes or replaces a cached member
 *
 * @category Guilds and members
 */
export interface DeletedMessageMember extends Omit<GuildMember, "username" | "isBot" | "user"> {}

/**
 * Known Fluxer community-profile bit flags. Other nonnegative 32-bit bits can be observed for forward compatibility
 *
 * @category Guilds and members
 */
export const GuildMemberProfileFlags: Readonly<{
    /** Mark the community-profile avatar as explicitly unset */
    AvatarUnset: 1
    /** Mark the community-profile banner as explicitly unset */
    BannerUnset: 2
}> = /* @__PURE__ */ Object.freeze({
    AvatarUnset: 1,
    BannerUnset: 2,
})

/**
 * Fluxer's per-community reply-mention preferences
 *
 * @category Guilds and members
 */
export const MemberMentionPreferences: Readonly<{
    /** Express no preference about mentions on replies */
    NoPreference: 0
    /** Prefer replies to mention this member */
    PreferMention: 1
    /** Prefer replies not to mention this member */
    PreferNoMention: 2
    /** Prefer no mention without warning when the sender opts in */
    PreferNoMentionNoWarning: 6
    /** Prefer mentions without warning when the sender opts out */
    PreferMentionNoWarning: 5
}> = /* @__PURE__ */ Object.freeze({
    NoPreference: 0,
    PreferMention: 1,
    PreferNoMention: 2,
    PreferNoMentionNoWarning: 6,
    PreferMentionNoWarning: 5,
})

/**
 * One of Fluxer's currently defined per-community reply-mention preferences
 *
 * @category Guilds and members
 */
export type MemberMentionPreference = (typeof MemberMentionPreferences)[keyof typeof MemberMentionPreferences]

/**
 * Change this bot's nickname and community-specific profile in one community
 *
 * Omitted properties are not sent and leave the provider value unchanged. Null clears the corresponding property.
 * Bots can set an avatar without a community-profile entitlement. Without it, Fluxer ignores new banners, bios and
 * accent colors. All four fields can be cleared. The response does not expose bio or pronouns,
 * leaving those fields write-only through this SDK. Fluxer performs its own image, content, verification and
 * permission checks after this SDK validates the input shape. Images are base64 image data, alone or as a data URI, and
 * base64 with nonzero bits before its = padding fails locally, as Fluxer refuses it. The encoded JSON body, including
 * the images, may hold up
 * to 29,010,604 bytes, the most Fluxer accepts for this route, so both images can be as large as Fluxer allows, 10 MiB
 * by default. A larger body fails with reason input before sending
 *
 * @category Guilds and members
 */
export interface MemberProfileEdit {
    /** Community nickname, or null, an empty string or only whitespace to clear it, as Fluxer reads each of them as
     * null. Otherwise, validation removes U+000C and U+202E, trims surrounding whitespace, and requires 1–32 UTF-16
     * code units. The original string is sent unchanged.
     * Fluxer names it nick
     */
    readonly nickname?: string | null
    /** Base64 image data or data URI, or null or an empty string to clear. Only setting an image requires the
     * community-profile entitlement
     */
    readonly avatar?: string | null
    /** Base64 image data or data URI, or null or an empty string to clear. Only setting an image requires the
     * community-profile entitlement
     */
    readonly banner?: string | null
    /** Community-profile biography, 1–1,000 normalized UTF-16 code units, or null or an empty string to clear it, as
     * Fluxer reads an empty string as null here. Fluxer's default instance limit is 320 code units and instances can
     * raise max_bio_length up to 1,000, so values above the instance's setting fail remotely. The response does not
     * return it. Validation removes U+000C and U+202E and trims surrounding whitespace, so a blank bio fails, as Fluxer
     * refuses it. The original string is sent unchanged
     */
    readonly bio?: string | null
    /** Community-profile pronouns, 1–40 normalized UTF-16 code units, or null or an empty string to clear them, as
     * Fluxer reads an empty string as null here. The response does not return them.
     * Validation removes U+000C and U+202E and trims surrounding whitespace, so blank pronouns fail, as Fluxer refuses
     * them. The original string is sent unchanged
     */
    readonly pronouns?: string | null
    /** RGB integer from 0 through 16,777,215, or null to clear. Setting a color, including zero, requires the entitlement */
    readonly accentColor?: number | null
    /** Nonnegative 32-bit profile bitfield, or null to clear. Known values are GuildMemberProfileFlags */
    readonly profileFlags?: number | null
    /** Per-community reply-mention preference, or null to clear the override */
    readonly mentionFlags?: MemberMentionPreference | null
}

/** Atomically change one or more moderator-controlled fields on a community member in a single PATCH request.
 * Omitted properties remain unchanged. Supply at least one defined field, because an empty input or unknown key fails
 * locally. Fluxer checks the specific permissions and hierarchy rules required for each included field
 *
 * @category Guilds and members
 */
export interface MemberEdit {
    /** Community nickname, or null, empty or whitespace to clear it. Otherwise 1–32 UTF-16 code units after
     * normalization. Fluxer names it nick
     */
    readonly nickname?: string | null
    /** Replacement list of 0–250 distinct positive decimal role IDs, excluding the implicit everyone role.
     * Fluxer retains omitted managed roles and rejects new managed assignments. Fluxer names this field roles
     */
    readonly roleIds?: readonly string[]
    /** Whether the member is community-muted in voice. Fluxer names it mute */
    readonly muted?: boolean
    /** Whether the member is community-deafened in voice. Fluxer names it deaf */
    readonly deafened?: boolean
    /** Positive decimal voice-channel ID to move the member to, or null or empty string to disconnect.
     * Fluxer names it channel_id
     */
    readonly channelId?: string | null
    /** Observed voice connection ID (1–32 normalized UTF-16 code units), or null or empty string to target all active
     * connections. Fluxer names it connection_id
     */
    readonly connectionId?: string | null
    /** ISO 8601 timestamp with timezone until which the member is timed out, or null or empty string to clear an active
     * timeout. Fluxer names it communication_disabled_until
     */
    readonly communicationDisabledUntil?: string | null
    /** Optional audit metadata for a timeout change, 1–512 normalized UTF-16 code units, or null or empty string for
     * none. Fluxer names it timeout_reason
     */
    readonly timeoutReason?: string | null
}

/** Select one REST page of community members, for example to inspect a bounded set or continue after a previous user ID.
 * Use members.iterate for bounded multi-page traversal. A page alone is not a complete guild snapshot
 *
 * @category Guilds and members
 */
export interface MemberQuery {
    /** Maximum member count, integer 1–1000, default 100 */
    readonly limit?: number
    /** Return user IDs greater than this decimal ID */
    readonly after?: string
}

/** Details of one community this bot belongs to, freshly returned by the REST membership list.
 * This is not a cached Guild and does not update a cached Guild. The permissions and approximate counts remain absent
 * when Fluxer omits them, including provider lookup failures. Absence is not zero or a complete-membership claim
 *
 * @category Guilds and members
 */
export interface GuildListSummary extends Guild {
    /** Raw unsigned permission bits that Fluxer made available for this membership. Omission is unavailable, not zero */
    readonly permissions?: bigint
    /** Provider-supplied approximate member count when withCounts was requested and Fluxer could obtain it */
    readonly approximateMemberCount?: number
    /** Provider-supplied approximate presence count when withCounts was requested and Fluxer could obtain it */
    readonly approximatePresenceCount?: number
    /** Whether Fluxer reports that threads, forum channels and media channels are available to the caller in this
     * community. Fluxer marks only available communities, so false also covers a list that never marks any, such as
     * one read with an OAuth access token
     */
    readonly threadsActive: boolean
}

/**
 * One remote page of the authenticated bot's community memberships
 *
 * @category Guilds and members
 */
export interface GuildListQuery {
    /** Page size, integer 1–200, default 200 */
    readonly limit?: number
    /** List the lowest community IDs strictly below this decimal ID. The ID need not be a current membership.
     * Fluxer ignores this bound when after is also set
     */
    readonly before?: string
    /** List the lowest community IDs strictly above this decimal ID, even after leaving that community.
     * When both bounds are set, this one takes precedence
     */
    readonly after?: string
    /** Request provider-supplied approximate member and presence counts. Defaults to false.
     * Fluxer can omit requested counts and permissions, so omitted fields remain unavailable rather than zero
     */
    readonly withCounts?: boolean
}

/**
 * Settings for members.fetchCanManage and roles.fetchCanManage: Whose rank to check, whether enabled caches may
 * replace remote reads and the shared deadline of any remote reads
 *
 * @category Options
 */
export interface CanManageOptions extends RequestOptions {
    /** User ID of the member whose rank is checked against the target, such as the moderator who ran a command.
     * Omit to check the bot itself. The actor must be a member of the target's community, or the read fails with notFound
     */
    readonly actorUserId?: string
    /**
     * Read each observation from an enabled cache before fetching it. Default false, which fetches every observation fresh.
     * The guild and member snapshots come from their caches when present, and roles come from cache when every needed
     * role (the target role and every explicit role of the checked members) is cached, otherwise one list read replaces
     * all of them. Only remote fetches count toward the deadline.
     * Cached observations reflect the last applied gateway events, so they can differ from Fluxer, and snapshots can
     * come from different moments.
     * With the caches disabled, the call behaves as it does by default. A value that is not a boolean fails with reason input
     */
    readonly preferCache?: boolean
}

/**
 * Timeout-only request settings. A timeoutReason is provider audit metadata, not a stored GuildMember field
 *
 * @category Options
 */
export interface TimeoutOptions extends AuditedRequestOptions {
    /** Optional timeout audit metadata. Null, an empty string, which Fluxer reads as null, or omission sends no
     * reason. Another string must contain 1–512 UTF-16 code units after U+000C and U+202E removal and
     * surrounding-whitespace trimming. The original string is sent unchanged
     */
    readonly timeoutReason?: string | null
}

/**
 * Whether a member is timed out: `"active"` while the expiry is in the future, `"none"` when the member has no timeout or
 * it has ended, and `"unknown"` when the member snapshot does not say
 *
 * @category Guilds and members
 */
export type MemberTimeoutState = "none" | "active" | "unknown"

/**
 * Settings for members.timeoutState
 *
 * @category Options
 */
export interface TimeoutStateOptions {
    /** Moment to evaluate the timeout at, such as to test a snapshot or a future time. Default the wall time of the Clock that the client was created with */
    readonly now?: Date
}

/** Ban an account from a community permanently or for a provider-managed duration, optionally deleting recent messages.
 * The server owns expiry and any requested deletion job. Removing or expiring a ban does not restore membership
 * or deleted messages
 *
 * @category Guilds and members
 */
export interface BanInput {
    /** Stored ban reason, up to 512 UTF-16 code units after U+000C and U+202E removal and surrounding-whitespace
     * trimming. The original string is sent unchanged. Omit it, or send an empty string, which Fluxer reads as null,
     * to use auditReason when supplied, otherwise no reason. A blank reason is stored as no reason without falling
     * back to auditReason
     */
    readonly reason?: string
    /** Ban length in milliseconds, in whole seconds: 0 or omitted for a permanent ban, or 60,000–63,072,000,000 (two years)
     * for a provider-managed temporary ban. A value with a millisecond part is rejected as input naming input.durationMs.
     * A `duration` command argument with `wholeSeconds: true`, `min: 60_000` and `max: 63_072_000_000` can be passed unchanged.
     * Expiry does not rejoin the user. No SDK timer or automatic unban request is created.
     * Provider database TTL expiry need not emit guildBanRemove. Reconcile with members.fetchBan or members.fetchBans rather than waiting for that event
     */
    readonly durationMs?: number
    /** How far back to delete the user's recent messages, in milliseconds and whole seconds, 0–604,800,000 (seven days), default 0.
     * Destructive asynchronous server job, separate from ban completion and not undone by unbanning
     */
    readonly deleteMessagesMs?: number
}

/** Recorded ban details returned by members.fetchBan and members.fetchBans, including available reason, moderator and expiry.
 * This frozen observation does not establish that the ban is still active at a later time
 *
 * @category Guilds and members
 */
export interface GuildBan extends MemberReference {
    /** Account username returned with this ban */
    readonly username: string
    /** Omitted upstream bot flag means false */
    readonly isBot: boolean
    /** Public identity of the banned account, with its discriminator and display name for telling accounts with the same
     * username apart. Absent when Fluxer's account data is incomplete
     */
    readonly user?: User
    /** Stored reason, preserving absent versus null */
    readonly reason?: string | null
    /** Decimal user ID of the moderator. "0" is the Fluxer system user, which records a ban that Fluxer staff placed */
    readonly moderatorId: string
    /** ISO 8601 time the ban was recorded */
    readonly bannedAt: string
    /** ISO 8601 expiry, null for permanent, omitted when unavailable. Database expiry need not emit a removal event */
    readonly expiresAt?: string | null
}

/**
 * Address one role inside its owning community for role reads and changes, without fetching it or retaining a client
 *
 * @category Roles and permissions
 */
export interface RoleReference {
    /** Decimal guild ID */
    readonly guildId: string
    /** Decimal role ID */
    readonly id: string
}

/** A community role that groups members and supplies permission grants, hierarchy rank and display settings.
 * Every community also has an implicit everyone role whose ID equals the guild ID.
 * This frozen snapshot is not a member's effective permissions and does not update as roles change
 *
 * @category Roles and permissions
 */
export interface GuildRole extends RoleReference {
    /** Role display name */
    readonly name: string
    /** RGB integer, zero means no explicit color */
    readonly color: number
    /** Community hierarchy position. Positions can tie, including newly created roles */
    readonly position: number
    /** Raw grants from Fluxer, including unknown future bits, as an unsigned 64-bit bigint */
    readonly permissions: bigint
    /** Whether members with this role are displayed as a separate group in the member list */
    readonly hoist: boolean
    /** Whether anyone can mention the role */
    readonly mentionable: boolean
    /** Whether Fluxer manages this role for a bot. Older servers and cache snapshots that omit the flag read as false */
    readonly managed: boolean
    /** Ownership details when supplied by Fluxer. Check managed before trying to assign or remove the role */
    readonly tags?: {
        /** Decimal ID of the bot that owns the role, when supplied */
        readonly botId?: string
    }
    /** Separate member-list ordering, preserving absent versus null */
    readonly hoistPosition?: number | null
    /** Image icon hash, not an image URL. Use assets.roleIcon for its URL. Null means no image icon, and omission means unavailable.
     * A role has at most one of icon and unicodeEmoji
     */
    readonly icon?: string | null
    /** Unicode emoji shown as the role's icon. Null means no emoji, and omission means unavailable */
    readonly unicodeEmoji?: string | null
}

/** Create a named community role with an optional color and permission grants.
 * New roles have no grants by default in this SDK. Use roles.edit afterward for hoist and mentionable settings.
 * Role creation does not assign the role to a member, and Fluxer chooses its initial hierarchy position
 *
 * @category Roles and permissions
 */
export interface RoleCreate {
    /** Role name, 1–100 UTF-16 code units after U+000C and U+202E removal and surrounding-whitespace trimming.
     * The original string is sent unchanged
     */
    readonly name: string
    /** RGB integer 0–16,777,215, default 0 */
    readonly color?: number
    /** Bigint from 0n through 9_223_372_036_854_775_807n, default 0n: Unlike raw Fluxer, never inherit everyone's grants implicitly. Explicit ViewChannelMembers replacements are advertised to Fluxer by the SDK.
     * While the instance has its soundboard off, Fluxer ignores changes to UseSoundboard and UseExternalSounds without an error, so read the returned role
     */
    readonly permissions?: bigint
    /** Base64 image data or data URI for the role's icon, or null or an empty string for none. Fluxer accepts a still image of at most
     * 256 KiB and from 32 through 1024 pixels on each side. Base64 with nonzero bits before its = padding fails locally.
     * It cannot be combined with an emoji or iconSourceRoleId
     */
    readonly icon?: string | null
    /** A single Unicode emoji to show as the role's icon, or null or an empty string for none. Fluxer refuses text and
     * more than one emoji
     */
    readonly unicodeEmoji?: string | null
    /** ID of a role in this community whose icon the new role copies. An image is stored again, so the copy outlives the source */
    readonly iconSourceRoleId?: string
}

/** Change the name, grants or display settings of an existing role.
 * Omitted fields stay unchanged and at least one defined field is required. The permissions field replaces grants instead of
 * adding to them. The implicit everyone role accepts only color and permissions. Use roles.reorder for hierarchy rank
 *
 * @category Roles and permissions
 */
export interface RoleEdit {
    /** Role name, 1–100 UTF-16 code units after U+000C and U+202E removal and surrounding-whitespace trimming.
     * The original string is sent unchanged
     */
    readonly name?: string
    /** RGB integer 0–16,777,215 */
    readonly color?: number
    /** Replace raw grants with a bigint from 0n through 9_223_372_036_854_775_807n, not an incremental grant. Explicit ViewChannelMembers replacements are advertised to Fluxer by the SDK.
     * While the instance has its soundboard off, Fluxer ignores changes to UseSoundboard and UseExternalSounds without an error, so read the returned role
     */
    readonly permissions?: bigint
    /** Display members separately */
    readonly hoist?: boolean
    /** Signed 32-bit member-list position. Null clears it */
    readonly hoistPosition?: number | null
    /** Allow anyone to mention this role */
    readonly mentionable?: boolean
    /** Base64 image data or data URI for the role's icon, under the same limits as RoleCreate.icon, or null or an empty string to remove the image.
     * Setting an image replaces an emoji icon, and both together fail
     */
    readonly icon?: string | null
    /** A single Unicode emoji to show as the role's icon, or null or an empty string to remove it. Setting an emoji
     * replaces an image icon
     */
    readonly unicodeEmoji?: string | null
}

/**
 * One bulk role update, not individual update events or a complete role list. Unchanged roles may be omitted
 *
 * @category Roles and permissions
 */
export interface GuildRoleUpdateBulk {
    /** Decimal guild ID */
    readonly guildId: string
    /** Frozen role observations delivered together */
    readonly roles: readonly GuildRole[]
}

export { Permissions } from "./internal/permissions-constants.js"

/**
 * One requested hierarchy position, not an absolute final-position guarantee
 *
 * @category Roles and permissions
 */
export interface RolePosition {
    /** Decimal role ID, excluding the implicit everyone role */
    readonly id: string
    /** Nonnegative safe integer ordering value. Fluxer normalizes positions and applies manageable-role constraints */
    readonly position: number
}

/**
 * One display-order assignment, independent of permission hierarchy and the role's hoist flag
 *
 * @category Roles and permissions
 */
export interface RoleHoistPosition {
    /** Decimal role ID, excluding everyone */
    readonly id: string
    /** Signed 32-bit display ordering value, not the permission-hierarchy position */
    readonly hoistPosition: number
}

/**
 * The guild or related-resource action named in an expected failure or SdkDefect
 *
 * @category Errors
 */
export type GuildOperation =
    | "permissions.calculate"
    | "permissions.calculateForRoles"
    | "permissions.fetch"
    | "permissions.fetchChannels"
    | `hierarchy.${"compare" | "compareDisplay" | "isAbove" | "canManage" | "highestRole" | "canManageRole" | "sort" | "isEveryoneRole" | "partitionManageableRoles"}`
    | `guildFeatures.${"toggles" | "patch"}`
    | "members.search"
    | `discovery.${"search" | "fetchStatus" | "fetchCategories" | "apply" | "edit" | "withdraw"}`
    | `invites.${"fetch" | "create" | "fetchForChannel" | "fetchForGuild" | "delete"}`
    | `${"emojis" | "stickers"}.${"get" | "fetchAll" | "fetchMetadata" | "fetchSource" | "create" | "createMany" | "clone" | "edit" | "delete"}`
    | `soundboard.${"fetchDefaults" | "fetchAll" | "fetch" | "fetchSource" | "create" | "edit" | "delete" | "play"}`
    | "instance.fetchBadges"
    | "instance.fetchExperiments"
    | "guilds.get"
    | "guilds.edit"
    | "guilds.fetchVanityUrl"
    | "guilds.editVanityUrl"
    | "auditLogs.fetchPage"
    | "members.get"
    | "members.getSelf"
    | "roles.get"
    | "roles.getAll"
    | "guilds.fetch"
    | "guilds.getOrFetch"
    | "guilds.fetchPage"
    | "guilds.leave"
    | "guilds.deleteOwnMessages"
    | "members.ban"
    | "members.unban"
    | "members.fetchBan"
    | "members.fetchBans"
    | "members.timeout"
    | "members.clearTimeout"
    | "members.timeoutState"
    | "members.kick"
    | "members.fetch"
    | "members.getOrFetch"
    | "members.fetchSelf"
    | "members.fetchCanManage"
    | "members.fetchPage"
    | "members.edit"
    | "members.editSelf"
    | "members.setNickname"
    | "members.move"
    | "members.disconnect"
    | "members.setMute"
    | "members.setDeaf"
    | "members.setRoles"
    | "members.addRole"
    | "members.addSelfRole"
    | "members.removeSelfRole"
    | "guilds.setSelfAssignableRoles"
    | "guilds.previewSelfAssignableRoles"
    | "guilds.applySelfAssignableRoles"
    | "members.removeRole"
    | "roles.fetchAll"
    | "roles.fetchMemberCounts"
    | "roles.getAllOrFetch"
    | "roles.fetchCanManage"
    | "roles.create"
    | "roles.edit"
    | "roles.delete"
    | "roles.reorder"
    | "roles.setHoistPositions"
    | "roles.resetHoistPositions"
    | "voice.fetchSelfState"
    | "voice.fetchUserState"
    | "voice.updateSelfState"
    | "voice.updateUserState"

/** Expected failure from guild, member, role and related resource operations.
 * Before retrying, check `operation` for the failed step, `reason` for the failure type and `outcome` for whether the request may have reached Fluxer.
 * Safe metadata excludes tokens, private input values and upstream response bodies. Default API methods return this
 * error in an Err, while Effect methods fail in the typed error channel. Local misuse is thrown instead: The
 * hierarchy helpers, permissions.calculate and cache lookups throw it with reason input for malformed input.
 * Cancellation and client closure use separate error types. An HTTP response does not establish that a corresponding
 * gateway event was delivered.
 * A missing-permission rejection lists the permissions that the operation needs in details.requiredPermissions when
 * the SDK knows them, as ApiErrorDetail describes
 *
 * @category Errors
 */
export class GuildOperationError extends FluxerlyError {
    /** Stable expected-failure discriminator */
    readonly _tag = "GuildOperationError"
    /** Requested operation */
    readonly operation: GuildOperation
    /** Failure category, described by {@link OperationReason} */
    readonly reason: OperationReason
    /** Whether the request may have reached Fluxer, described by {@link OperationOutcome} */
    readonly outcome: OperationOutcome
    /** HTTP status when available, otherwise null */
    readonly status: number | null
    /** Usable server-required retry wait in milliseconds, otherwise null */
    readonly retryAfterMs: number | null
    /** Safe classification of why Fluxer rejected the request, or null when the response could not be classified */
    readonly apiError: ApiErrorDetail | null
    /** Safe explanation of the locally invalid property, or null when no input problem could be identified */
    readonly inputValidation: InputValidationDetail | null
    /** Create the failure from its operation, reason and outcome, with optional status, retry wait, API detail, input detail and cause */
    constructor(options: OperationErrorOptions<GuildOperation>) {
        const fields = operationErrorFields(options)
        super(operationErrorText("Guild", fields), operationErrorSettings("guild", fields, options.cause))
        this.operation = fields.operation
        this.reason = fields.reason
        this.outcome = fields.outcome
        this.status = fields.status
        this.retryAfterMs = fields.retryAfterMs
        this.apiError = fields.apiError
        this.inputValidation = freezeInputValidationDetail(fields.inputValidation)
        this.name = this._tag
    }
}

/**
 * Native interruption is outside this union. Default API methods additionally return CancelledError
 *
 * @category Errors
 */
export type GuildOperationFailure = GuildOperationError | ClientClosedError

/**
 * Toggle changes applied by guildFeatures.patch to a community's current feature list without dropping unrelated toggles
 *
 * @category Guilds and members
 */
export interface GuildFeaturePatch {
    /** Bot-toggleable features to turn on */
    readonly enable?: readonly GuildFeatureToggle[]
    /** Bot-toggleable features to turn off */
    readonly disable?: readonly GuildFeatureToggle[]
}

/**
 * Pure helpers for reading and updating bot-toggleable community features safely for guilds.edit
 *
 * @category Guilds and members
 */
export type GuildFeatureHelpers = Readonly<{
    /**
     * Filter an observed community feature list (such as `guild.features`) to the bot-toggleable subset defined in
     * GuildFeatureToggles, preserving first-seen order without duplicates.
     * Throws GuildOperationError guildFeatures.toggles/input when features is not an array of strings
     */
    toggles(features: readonly string[]): readonly GuildFeatureToggle[]
    /**
     * Produce a complete `featureToggles` array for `guilds.edit` by keeping every existing bot-toggleable feature in
     * `features`, turning off those in `changes.disable` and turning on those in `changes.enable`.
     * Server-managed and unknown features in `features` are filtered out automatically, while unrelated toggles such as
     * `VisitsEnabled` or cloning flags stay preserved.
     * Throws GuildOperationError guildFeatures.patch/input for invalid lists, unsupported keys, unknown toggle names or
     * a toggle listed in both `enable` and `disable`
     */
    patch(features: readonly string[], changes: GuildFeaturePatch): readonly GuildFeatureToggle[]
}>

const validFeatureToggles: ReadonlySet<string> = /* @__PURE__ */ new Set(
    /* @__PURE__ */ Object.values(GuildFeatureToggles),
)

function featureInputError(
    operation: "guildFeatures.toggles" | "guildFeatures.patch",
    path: string,
    constraint: InputValidationDetail["constraint"],
    explanation: string,
): GuildOperationError {
    return new GuildOperationError({
        operation,
        reason: "input",
        outcome: "notDispatched",
        inputValidation: { path, constraint, explanation },
    })
}

function extractFeatureToggles(
    features: unknown,
    operation: "guildFeatures.toggles" | "guildFeatures.patch",
): readonly GuildFeatureToggle[] {
    if (!Array.isArray(features))
        throw featureInputError(operation, "features", "type", "Guild features must be an array of strings")
    const result: GuildFeatureToggle[] = []
    const seen = new Set<string>()
    for (let index = 0; index < features.length; index++) {
        const entry: unknown = features[index]
        if (typeof entry !== "string")
            throw featureInputError(operation, "features[]", "type", "Every guild feature entry must be a string")
        if (validFeatureToggles.has(entry) && !seen.has(entry)) {
            seen.add(entry)
            result.push(entry as GuildFeatureToggle)
        }
    }
    return Object.freeze(result)
}

function validateToggleList(value: unknown, path: string): readonly GuildFeatureToggle[] {
    if (!Array.isArray(value))
        throw featureInputError("guildFeatures.patch", path, "type", "Feature toggle updates must be arrays")
    const result: GuildFeatureToggle[] = []
    const seen = new Set<string>()
    for (let index = 0; index < value.length; index++) {
        const entry: unknown = value[index]
        if (typeof entry !== "string" || !validFeatureToggles.has(entry))
            throw featureInputError(
                "guildFeatures.patch",
                `${path}[]`,
                "allowedValue",
                "Feature toggle entries must be values from GuildFeatureToggles",
            )
        if (!seen.has(entry)) {
            seen.add(entry)
            result.push(entry as GuildFeatureToggle)
        }
    }
    return result
}

/**
 * Pure helpers for extracting and patching bot-toggleable features from `guild.features` so `guilds.edit` preserves
 * unrelated toggles
 *
 * @category Guilds and members
 */
export const guildFeatures: GuildFeatureHelpers = /* @__PURE__ */ Object.freeze({
    toggles(features: readonly string[]): readonly GuildFeatureToggle[] {
        return extractFeatureToggles(features, "guildFeatures.toggles")
    },
    patch(features: readonly string[], changes: GuildFeaturePatch): readonly GuildFeatureToggle[] {
        const current = extractFeatureToggles(features, "guildFeatures.patch")
        if (typeof changes !== "object" || changes === null || Array.isArray(changes))
            throw featureInputError("guildFeatures.patch", "changes", "type", "Feature patch must be an object")
        for (const key of Object.keys(changes))
            if (key !== "enable" && key !== "disable")
                throw featureInputError(
                    "guildFeatures.patch",
                    `changes.${key}`,
                    "allowedFields",
                    'Feature patch supports only "enable" and "disable"',
                )
        const toEnable = changes.enable === undefined ? [] : validateToggleList(changes.enable, "changes.enable")
        const toDisable = changes.disable === undefined ? [] : validateToggleList(changes.disable, "changes.disable")
        const disableSet = new Set<string>(toDisable)
        for (const toggle of toEnable)
            if (disableSet.has(toggle))
                throw featureInputError(
                    "guildFeatures.patch",
                    "changes",
                    "relationship",
                    "A feature toggle cannot be both enabled and disabled in the same patch",
                )
        const next: GuildFeatureToggle[] = []
        const seen = new Set<string>()
        for (const toggle of current) {
            if (!disableSet.has(toggle) && !seen.has(toggle)) {
                seen.add(toggle)
                next.push(toggle)
            }
        }
        for (const toggle of toEnable) {
            if (!seen.has(toggle)) {
                seen.add(toggle)
                next.push(toggle)
            }
        }
        return Object.freeze(next)
    },
})

/** A saved group of roles members can choose for themselves
 * @category Guilds and members
 */
export interface SelfAssignableRoleSection {
    /** Server-assigned section ID */
    readonly id: string
    /** Markdown shown above the choices */
    readonly content: string
    /** Roles in display order, with plain-text descriptions */
    readonly roles: readonly {
        /** ID of an existing guild role */
        readonly id: string
        /** Plain text displayed beside the role */
        readonly description: string
    }[]
    /** Maximum simultaneous choices, or null for unlimited */
    readonly maxRoles: number | null
    /** Members need at least one of these roles to add a choice when the list is nonempty */
    readonly requiredRoleIds: readonly string[]
}

/** One section in a complete replacement, up to ten sections per guild
 * @category Guilds and members
 */
export interface SelfAssignableRoleSectionInput {
    /** Keep an existing section ID or omit to create a section */
    readonly id?: string
    /** Markdown up to 1000 characters, default empty */
    readonly content?: string
    /** One through 25 choices with optional plain-text descriptions up to 100 characters */
    readonly roles: readonly {
        /** ID of an existing guild role */
        readonly id: string
        /** Plain text displayed beside the role */
        readonly description?: string
    }[]
    /** Limit to 1 through 25 choices. One swaps the previous choice. Omit or pass null for unlimited */
    readonly maxRoles?: number | null
    /** Up to 25 roles, any one required to add a choice. Omit or pass an empty list for open access.
     * Fluxer's request schema also mentions removal, but GuildSelfAssignableRoleService permits leaving after access is lost */
    readonly requiredRoleIds?: readonly string[]
}

/** Changes to review before replacing role choices. A patch keeps untouched sections in place.
 * Each supplied section is complete, including its access requirements
 * @category Guilds and members
 */
export type SelfAssignableRoleChanges =
    | {
          /** Replace the entire list, in order. An empty list clears it */
          readonly replace: readonly SelfAssignableRoleSectionInput[]
      }
    | {
          /** Replace sections with matching IDs in place and append sections without IDs */
          readonly upsert?: readonly SelfAssignableRoleSectionInput[]
          /** Existing section IDs to remove */
          readonly remove?: readonly string[]
      }

/** Frozen role menu preview bound to its creating client. Pass the original to guilds.applySelfAssignableRoles after review
 * @category Guilds and members
 */
export interface SelfAssignableRolePreview {
    /** Community whose full menu was read */
    readonly guildId: string
    /** Server state observed by this preview */
    readonly before: readonly SelfAssignableRoleSection[]
    /** Complete proposed replacement in display order. New sections have no ID yet */
    readonly after: readonly SelfAssignableRoleSectionInput[]
    /** Existing sections disappearing entirely */
    readonly removedSectionIds: readonly string[]
    /** IDs of choices disappearing from all sections */
    readonly removedRoleIds: readonly string[]
    /** IDs newly offered as choices */
    readonly addedRoleIds: readonly string[]
    /** Retained sections whose eligibility rules change. Inspect before and after to see who qualifies */
    readonly changedRequirementSectionIds: readonly string[]
    /** Retained sections left empty by earlier role deletions. Fill or remove these explicitly before applying */
    readonly emptySectionIds: readonly string[]
}
