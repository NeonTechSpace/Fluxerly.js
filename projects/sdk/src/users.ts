import type { RequestOptions } from "./client.js"
import type { ClientClosedError } from "./errors.js"
import { operationErrorFields, operationErrorSettings, operationErrorText, type ApiErrorDetail } from "./api-errors.js"
import { FluxerlyError, type OperationErrorOptions, type OperationOutcome, type OperationReason } from "./errors.js"
import type { GuildMember } from "./guilds.js"
import { freezeInputValidationDetail, type InputValidationDetail } from "./input-validation.js"
import type { Message, MessageCore } from "./messages.js"

/**
 * Account flag bits defined by Fluxer for User.flags and OAuthIdentity.flags.
 * Fluxer's UserConstants.ts defines PROFILE_HIDDEN as bit 7 (128), while PUBLIC_USER_FLAGS masks bits 1 through 64
 * (Staff through Spammer) on public user objects
 *
 * @category Users and DMs
 */
export const UserFlags: Readonly<{
    /** Fluxer staff account (1 << 0) */
    Staff: 1
    /** Fluxer partner account (1 << 2) */
    Partner: 4
    /** Fluxer bug hunter (1 << 3) */
    BugHunter: 8
    /** Verified friendly bot (1 << 4) */
    FriendlyBot: 16
    /** Bot pending manual friendly-bot approval (1 << 5) */
    FriendlyBotManualApproval: 32
    /** Account flagged as a spammer (1 << 6) */
    Spammer: 64
    /** Account profile hidden flag (1 << 7). Defined in Fluxer UserConstants.ts outside PUBLIC_USER_FLAGS */
    ProfileHidden: 128
}> = /* @__PURE__ */ Object.freeze({
    Staff: 1,
    Partner: 4,
    BugHunter: 8,
    FriendlyBot: 16,
    FriendlyBotManualApproval: 32,
    Spammer: 64,
    ProfileHidden: 128,
})

/**
 * One named account flag bit from UserFlags
 *
 * @category Users and DMs
 */
export type UserFlag = (typeof UserFlags)[keyof typeof UserFlags]

/**
 * External profile connection types defined by Fluxer's ConnectionConstants.ts
 *
 * @category Users and DMs
 */
export const ConnectionTypes: Readonly<{
    /** Bluesky social account connection */
    Bluesky: "bsky"
    /** Custom domain ownership connection */
    Domain: "domain"
    /** OAuth or OpenID Connect provider configured on the instance */
    OAuth: "oauth"
}> = /* @__PURE__ */ Object.freeze({
    Bluesky: "bsky",
    Domain: "domain",
    OAuth: "oauth",
})

/**
 * One external profile connection type from ConnectionTypes
 *
 * @category Users and DMs
 */
export type ConnectionType = (typeof ConnectionTypes)[keyof typeof ConnectionTypes]

/**
 * Bitfield flags controlling who can view an external connection on a user profile
 *
 * @category Users and DMs
 */
export const ConnectionVisibilityFlags: Readonly<{
    /** Allow anyone viewing the profile to see this connection (1 << 0) */
    Everyone: 1
    /** Allow friends to see this connection (1 << 1) */
    Friends: 2
    /** Allow members from mutual communities to see this connection (1 << 2) */
    MutualGuilds: 4
}> = /* @__PURE__ */ Object.freeze({
    Everyone: 1,
    Friends: 2,
    MutualGuilds: 4,
})

/**
 * One visibility bitfield value from ConnectionVisibilityFlags
 *
 * @category Users and DMs
 */
export type ConnectionVisibilityFlag = (typeof ConnectionVisibilityFlags)[keyof typeof ConnectionVisibilityFlags]

/**
 * Premium subscription types reported on user profiles and private account snapshots
 *
 * @category Users and DMs
 */
export const UserPremiumTypes: Readonly<{
    /** No active premium subscription */
    None: 0
    /** Active recurring premium subscription */
    Subscription: 1
    /** Lifetime premium entitlement */
    Lifetime: 2
}> = /* @__PURE__ */ Object.freeze({
    None: 0,
    Subscription: 1,
    Lifetime: 2,
})

/**
 * One premium subscription type from UserPremiumTypes
 *
 * @category Users and DMs
 */
export type UserPremiumType = (typeof UserPremiumTypes)[keyof typeof UserPremiumTypes]

/**
 * Multi-factor authenticator types configured on a Fluxer account
 *
 * @category Users and DMs
 */
export const UserAuthenticatorTypes: Readonly<{
    /** Time-based one-time password authenticator */
    Totp: 0
    /** WebAuthn security key or passkey authenticator */
    WebAuthn: 2
}> = /* @__PURE__ */ Object.freeze({
    Totp: 0,
    WebAuthn: 2,
})

/**
 * One authenticator type from UserAuthenticatorTypes
 *
 * @category Users and DMs
 */
export type UserAuthenticatorType = (typeof UserAuthenticatorTypes)[keyof typeof UserAuthenticatorTypes]

/** Public identity of a Fluxer account, suitable for displaying who sent a message or belongs to a conversation.
 * This returned data cannot be changed and does not update when the account changes.
 * Community nicknames and community-specific profile settings are separate from this account-wide identity
 *
 * @category Users and DMs
 */
export interface User {
    /** Decimal account ID */
    readonly id: string
    /** Account username, not unique by itself */
    readonly username: string
    /** Provider discriminator used with username to distinguish accounts with the same username */
    readonly discriminator: string
    /** Account-wide name shown instead of username where supported, or null when unset. Fluxer names it global_name */
    readonly displayName: string | null
    /** Avatar asset hash, not an image URL, or null when no avatar is supplied */
    readonly avatar: string | null
    /** Dominant avatar color, or null */
    readonly avatarColor: number | null
    /** Whether Fluxer identifies this account as a bot. Fluxer names it bot */
    readonly isBot: boolean
    /** Whether Fluxer identifies this account as a system user. Fluxer names it system */
    readonly isSystem: boolean
    /** Public account flags returned by Fluxer */
    readonly flags: number
    /** Account-wide reply mention preference: 0 for none, 1 to prefer a mention, 2 to prefer no mention.
     * Values 5 and 6 have the same preferences as 1 and 2 without a warning on override.
     * Absent when Fluxer omits it, which means no preference, and when Fluxer sends a value this SDK version does not
     * know, so a new preference never fails the read. This is descriptive only, and sending and replying keep using
     * explicit AllowedMentions
     */
    readonly mentionFlags?: 0 | 1 | 2 | 5 | 6
}

/**
 * Legacy delayed bulk message deletion status reported on SelfUser when in progress
 *
 * @category Users and DMs
 */
export interface PendingBulkMessageDeletion {
    /** ISO 8601 timestamp when the deletion was scheduled */
    readonly scheduledAt: string
    /** Number of channels containing messages scheduled for deletion */
    readonly channelCount: number
    /** Total number of messages scheduled for deletion */
    readonly messageCount: number
}

/**
 * The bot's own account as returned by users.fetchSelf from GET /users/@me.
 * Extends User with private account, profile, security and premium fields when supplied by Fluxer.
 * Private fields are optional because older servers may omit them. OAuthClient.fetchUser returns an OAuthUser instead,
 * without the private fields that Fluxer fills with placeholders for access tokens
 * User caches and cache snapshots strip this value back to public User fields before storage
 *
 * @category Users and DMs
 */
export interface SelfUser extends User {
    /** Whether the account has instance staff privileges */
    readonly isStaff?: boolean
    /** Access control list entries assigned to the account */
    readonly acls?: readonly string[]
    /** Special traits assigned to the account */
    readonly traits?: readonly string[]
    /** Email address associated with the account, or null when absent or withheld */
    readonly email?: string | null
    /** Whether the current email address is marked as bounced by the mail provider */
    readonly emailBounced?: boolean
    /** Legacy phone verification flag */
    readonly hasVerifiedPhone?: boolean
    /** Account biography text, or null */
    readonly bio?: string | null
    /** Preferred pronouns, or null */
    readonly pronouns?: string | null
    /** Packed accent color integer, or null */
    readonly accentColor?: number | null
    /** Saved IANA timezone identifier, or null */
    readonly timezone?: string | null
    /** Bitfield controlling who can view the saved profile timezone */
    readonly timezonePrivacyFlags?: number
    /** Profile banner hash, or null */
    readonly banner?: string | null
    /** Default banner color when no custom banner is set, or null */
    readonly bannerColor?: number | null
    /** Whether multi-factor authentication is enabled */
    readonly mfaEnabled?: boolean
    /** Configured multi-factor authenticator types */
    readonly authenticatorTypes?: readonly UserAuthenticatorType[]
    /** Whether the email address has been verified */
    readonly verified?: boolean
    /** Whether the account is currently limited */
    readonly accountLimited?: boolean
    /** Active premium subscription type, or null */
    readonly premiumType?: UserPremiumType | null
    /** ISO 8601 timestamp of when premium was first activated, or null */
    readonly premiumSince?: string | null
    /** ISO 8601 timestamp of when premium access ends, or null */
    readonly premiumUntil?: string | null
    /** Whether premium is scheduled to cancel at the end of the billing period */
    readonly premiumWillCancel?: boolean
    /** Billing cycle identifier for the premium subscription, or null */
    readonly premiumBillingCycle?: string | null
    /** Sequence number for lifetime premium subscribers, or null */
    readonly premiumLifetimeSequence?: number | null
    /** ISO 8601 timestamp when premium grace access ends, or null */
    readonly premiumGraceEndsAt?: string | null
    /** Whether the account uses a premium-only discriminator */
    readonly premiumDiscriminator?: boolean
    /** Keys of profile badges hidden from other users */
    readonly hiddenProfileBadges?: readonly string[]
    /** Legacy flag indicating whether the premium badge is hidden */
    readonly premiumBadgeHidden?: boolean
    /** Whether the premium badge displays a masked appearance */
    readonly premiumBadgeMasked?: boolean
    /** Whether the premium start timestamp is hidden */
    readonly premiumBadgeTimestampHidden?: boolean
    /** Legacy flag indicating whether the lifetime sequence badge is hidden */
    readonly premiumBadgeSequenceHidden?: boolean
    /** Whether premium purchases are disabled for this account */
    readonly premiumPurchaseDisabled?: boolean
    /** Whether premium features are enabled via override */
    readonly premiumEnabledOverride?: boolean
    /** Whether premium perks are temporarily disabled for this account */
    readonly premiumPerksDisabled?: boolean
    /** Legacy flag indicating whether the Operator Pass badge is hidden */
    readonly operatorPassBadgeHidden?: boolean
    /** Whether the Operator Pass start timestamp is hidden */
    readonly operatorPassBadgeTimestampHidden?: boolean
    /** Whether the Operator Pass count is hidden */
    readonly operatorPassBadgeCountHidden?: boolean
    /** ISO 8601 timestamp of when the account received an Operator Pass, or null */
    readonly operatorPassSince?: string | null
    /** ISO 8601 timestamp of the last password change, or null */
    readonly passwordLastChangedAt?: string | null
    /** ISO 8601 timestamp of the last bulk voice-activity-sharing preference change, or null */
    readonly lastVoiceActivitySharingChangeAt?: string | null
    /** Legacy required-action identifiers */
    readonly requiredActions?: readonly string[]
    /** Whether the account is permitted to view age-restricted content */
    readonly nsfwAllowed?: boolean
    /** Whether the account has dismissed premium onboarding */
    readonly hasDismissedPremiumOnboarding?: boolean
    /** Whether the account has ever completed a purchase */
    readonly hasEverPurchased?: boolean
    /** Whether there are unread items in the gift inventory */
    readonly hasUnreadGiftInventory?: boolean
    /** Count of unread items in the gift inventory */
    readonly unreadGiftInventoryCount?: number
    /** Delayed bulk message deletion request status when active, or null */
    readonly pendingBulkMessageDeletion?: PendingBulkMessageDeletion | null
    /** Whether mature content displays without blur where regionally gated */
    readonly matureContentUnlocked?: boolean
    /** ISO 8601 timestamp of the latest terms-of-service agreement, or null */
    readonly termsAgreedAt?: string | null
    /** ISO 8601 timestamp when the current privacy policy was shown, or null */
    readonly privacyAgreedAt?: string | null
    /** Whether the account has a sign-in method configured for other devices */
    readonly claimed?: boolean
    /** Account verification progression tier such as unclaimed, unverified or verified */
    readonly accountTier?: "unclaimed" | "unverified" | "verified" | (string & {})
    /** Remaining verification step, or null once verified */
    readonly verificationNeed?: "add_email" | "confirm_email" | "password" | (string & {}) | null
    /** Whether the account has a password configured */
    readonly hasPassword?: boolean
    /** Whether the account still needs to submit a date of birth */
    readonly dateOfBirthRequired?: boolean
    /** Whether the date-of-birth prompt may be skipped */
    readonly dateOfBirthSkippable?: boolean
    /** Whether an app store confirmed an adult age range */
    readonly hasAgeRange?: boolean
    /** Whether the profile is restricted until email confirmation */
    readonly profileRestricted?: boolean
}

/**
 * Input for checking whether a username and discriminator tag combination is already taken
 *
 * @category Users and DMs
 */
export interface UserTagCheckInput {
    /** Candidate username: 1 through 32 ASCII letters, digits or underscores */
    readonly username: string
    /** Candidate discriminator: 1 through 4 ASCII digits */
    readonly discriminator: string
}

/**
 * Result of checking username and discriminator availability via client.users.checkTag
 *
 * @category Users and DMs
 */
export interface UserTagCheckResult {
    /** Whether the username and discriminator combination is already in use */
    readonly taken: boolean
}

/**
 * One verified external connection returned on a user profile or via OAuthClient.fetchConnections
 *
 * @category Users and DMs
 */
export interface UserConnection {
    /** Provider connection identifier, which may be empty and is not necessarily a decimal account ID */
    readonly id: string
    /** Connection kind such as bsky, domain or oauth */
    readonly type: ConnectionType | (string & {})
    /** Provider connection display name, handle or domain */
    readonly name: string
    /** Whether Fluxer reports that the connection is verified */
    readonly verified: boolean
    /** Visibility bitfield from ConnectionVisibilityFlags, preserved as a non-negative 32-bit integer */
    readonly visibilityFlags: number
    /** Display sort-order value, preserved without reordering the returned list */
    readonly sortOrder: number
    /** For oauth connections, the instance connection provider ID, or null when absent or for other types */
    readonly providerId: string | null
    /** Link to the connected account or domain, or null when there is none */
    readonly url: string | null
}

/**
 * One mutual community summary returned on UserProfile when withMutualGuilds is requested
 *
 * @category Users and DMs
 */
export interface MutualGuild {
    /** Decimal ID of the mutual community */
    readonly id: string
    /** Target user's nickname in this community, or null when unset */
    readonly nickname: string | null
}

/** Choose optional community context and mutual-relationship expansions for users.fetchProfile.
 * Omit guildId for the account-wide profile
 *
 * @category Users and DMs
 */
export interface UserProfileQuery {
    /** Decimal guild ID whose member and profile settings to include when Fluxer supplies them */
    readonly guildId?: string
    /** Include mutual friends in the returned profile when supported by Fluxer. Defaults to false */
    readonly withMutualFriends?: boolean
    /** Include mutual communities in the returned profile when supported by Fluxer. Defaults to false */
    readonly withMutualGuilds?: boolean
}

/** Displayable biography, pronouns and visual customization from a profile read.
 * Null can mean either that the value is unset or that Fluxer hid it for privacy. These fields alone cannot distinguish those cases.
 * Undefined bannerColor means Fluxer did not supply it
 *
 * @category Users and DMs
 */
export interface UserProfileFields {
    /** Biography, null when absent or hidden by profile privacy */
    readonly bio: string | null
    /** Pronouns, null when absent or hidden by profile privacy */
    readonly pronouns: string | null
    /** Banner hash, or null when absent or withheld by Fluxer */
    readonly banner: string | null
    /** Account-profile banner color when Fluxer supplies it. Community-specific profiles do not supply this field */
    readonly bannerColor?: number | null
    /** Packed profile accent color, or null */
    readonly accentColor: number | null
}

/** One public badge from a profile read, with what a client needs to draw it.
 * Fluxer can add badge kinds, so draw an unknown kind from label, asset, assetUrl and caption like any other
 *
 * @category Users and DMs
 */
export interface ProfileBadge {
    /** Stable identity, unique within the list. It equals kind for a built-in badge and is custom:{id} for a custom badge */
    readonly key: string
    /** Badge type, such as staff, partner, bug_hunter, operator_pass, visionary, visionary_number, plutonium, custom or premium.
     * Other strings are kinds this SDK version does not know, kept as Fluxer sent them
     */
    readonly kind:
        | "staff"
        | "partner"
        | "bug_hunter"
        | "operator_pass"
        | "visionary"
        | "visionary_number"
        | "plutonium"
        | "custom"
        | "premium"
        | (string & {})
    /** Full description localized for the viewer, for a tooltip, and alt text when caption is null */
    readonly label: string
    /** Image hash served at the instance's static CDN as badges/{asset}.webp, or null for a text badge or one with assetUrl */
    readonly asset: string | null
    /** Absolute image URL for a badge without a static image hash, such as a custom badge, or null */
    readonly assetUrl: string | null
    /** Image hash to use instead of asset at 20 pixels and smaller, when Fluxer supplies one */
    readonly smallAsset?: string
    /** Image width divided by its height, or null for a square badge */
    readonly aspectRatio: number | null
    /** Short text such as #42: Alt text for a badge with an image, and the shown text for one without. Null when label covers it */
    readonly caption: string | null
    /** Absolute URL to open when the badge is clicked, or null */
    readonly href: string | null
    /** How many passes the badge stands for, from 2. The badge art already shows it, so do not draw it again */
    readonly count?: number
    /** Screen reader label with the full count, used instead of label when present */
    readonly accessibleLabel?: string
    /** Richer tooltip content, absent when label is the whole tooltip */
    readonly details?: {
        /** First line of the tooltip, shown under the larger badge art */
        readonly title: string
        /** Further tooltip lines, in order */
        readonly lines: readonly string[]
    }
    /** The holder's quote from Fluxer's Operators' wall, absent while the wall does not show it or Fluxer sends null.
     * It is plain text: Show it in straight double quotes after the other tooltip lines and never parse it as markup
     */
    readonly quote?: string
}

/** Result of users.fetchProfile, combining public identity with the profile, member, badge, connection and mutual
 * context Fluxer allowed this caller to see. Account-wide and community-specific settings remain separate.
 * The frozen result does not populate user or member caches
 *
 * @category Users and DMs
 */
export interface UserProfile {
    /** Public account identity returned with this profile, without updating the cache */
    readonly user: User
    /** Account-wide profile fields */
    readonly profile: UserProfileFields
    /** Explicit community-context profile fields, or null when Fluxer did not supply them. Null does not establish membership */
    readonly guildProfile: UserProfileFields | null
    /** Whether Fluxer limited this read by profile privacy. Its omitted unrestricted marker becomes false */
    readonly isLimited: boolean
    /** Public badges in Fluxer's display order, when supplied by the instance. Fluxer applies profile visibility before
     * returning this list, and an empty list means there is nothing to show
     */
    readonly profileBadges?: readonly ProfileBadge[]
    /** Full community member snapshot when query.guildId was supplied and Fluxer returned a complete GuildMember */
    readonly guildMember?: GuildMember
    /** Mutual communities returned when query.withMutualGuilds was requested */
    readonly mutualGuilds?: readonly MutualGuild[]
    /** Mutual friends returned when query.withMutualFriends was requested */
    readonly mutualFriends?: readonly User[]
    /** Verified external connections visible on the profile */
    readonly connectedAccounts?: readonly UserConnection[]
    /** Current profile timezone offset in minutes from UTC, or null when hidden or unset, omitted when absent */
    readonly timezoneOffset?: number | null
    /** Legacy premium subscription type when supplied by Fluxer */
    readonly premiumType?: UserPremiumType
    /** Legacy ISO 8601 timestamp of when premium was activated when supplied by Fluxer */
    readonly premiumSince?: string
    /** Legacy lifetime premium sequence number when supplied by Fluxer */
    readonly premiumLifetimeSequence?: number
    /** ISO 8601 timestamp of when the user received an Operator Pass, or null when absent or hidden */
    readonly operatorPassSince?: string | null
    /** Number of badges hidden by the user from other viewers, present only on the caller's own profile */
    readonly hiddenProfileBadgeCount?: number
}

/** A one-to-one direct message or group conversation outside a community.
 * Pass id to the messages API to address this conversation. The frozen snapshot describes returned settings and
 * recipients, not current access or proof that a later message can be delivered
 *
 * @category Users and DMs
 */
export interface DirectMessageChannel {
    /** Decimal channel ID, accepted by the existing messages API */
    readonly id: string
    /** Explicitly distinguishes one-to-one and group conversations */
    readonly type: "dm" | "group"
    /** Public recipient snapshots supplied by Fluxer, not necessarily including the current bot */
    readonly recipients: readonly User[]
    /** Group name, or null when absent */
    readonly name: string | null
    /** Group icon hash, or null */
    readonly icon: string | null
    /** Group owner ID, or null for a one-to-one DM */
    readonly ownerId: string | null
    /** Supplied nickname overrides, keyed by decimal user ID. Fluxer names it nicks */
    readonly nicknames: Readonly<Record<string, string>>
    /** Last message ID supplied by Fluxer, or null. Kept from when the conversation was observed. Sending messages does not
     * update a cached conversation's value, so fetch it for a current value
     */
    readonly lastMessageId: string | null
    /** ISO 8601 time of the most recent pin, or null when nothing was ever pinned. Unpinning does not clear it. Absent when
     * Fluxer omits it
     */
    readonly lastPinTimestamp?: string | null
    /** Whether the group is marked as adult content. Fluxer sends it only for groups, so it is absent for a one-to-one DM */
    readonly nsfw?: boolean
}

/** Rename a group conversation, change its icon, adult-content flag or nicknames, or transfer its ownership.
 * Omitted fields remain unchanged. This does not create a group or add recipients. Fluxer enforces membership and
 * ownership, and an error after dispatch does not prove that earlier changes were rolled back
 *
 * @category Users and DMs
 */
export interface DirectMessageGroupEdit {
    /** Group name, or null or an empty string to clear it, as Fluxer reads an empty string as null here. Raw input may
     * contain at most 10,000 UTF-16 code units. For validation,
     * Fluxer's general-name rules remove U+000C and U+202E, trim surrounding whitespace, strip provider-defined
     * invisible characters, normalize whitespace and collapse its runs, then require 1–100 UTF-16 code units. The SDK
     * sends the original string without lowercasing or hyphenating it
     */
    readonly name?: string | null
    /** Base64 image data or data URI, or null or an empty string to clear. Fluxer validates the image, and base64 with nonzero bits before
     * its = padding fails locally. The encoded edit may hold up to 15,029,592 bytes,
     * the most Fluxer accepts for this route, so the icon can be as large as Fluxer allows, 10 MiB by default
     */
    readonly icon?: string | null
    /** Transfer ownership to an existing non-bot recipient. Requires current ownership. Fluxer reads an empty string
     * as null and then ignores the field, so it changes nothing
     */
    readonly ownerId?: string
    /** Nicknames keyed by user ID. A nickname must contain at most 32 UTF-16 code units after U+000C and U+202E removal
     * and surrounding-whitespace trimming. The original string is sent unchanged, and null, an empty string or a blank
     * string clears that nickname. Non-owners may change only their own.
     * Fluxer reads an empty object, or one whose values are all null or empty strings, as null for the whole field,
     * which clears every nickname in the group and needs ownership, so a non-owner's request then fails with reason
     * `rejected`. To clear only the listed nicknames, use a blank string such as `" "`, which Fluxer keeps until it
     * trims it and clears that nickname. Fluxer names it nicks
     */
    readonly nicknames?: Readonly<Record<string, string | null>> | null
    /** Whether the group DM is marked as adult (18+) content, or null to clear/default */
    readonly nsfw?: boolean | null
}

/**
 * Request options for closing a private conversation or removing a group DM recipient
 *
 * @category Options
 */
export interface DirectMessageCloseOptions extends RequestOptions {
    /** Whether to suppress the system message when leaving a group DM. Defaults to false */
    readonly silent?: boolean
    /** Whether to also delete all messages the caller authored in the group DM before leaving. Defaults to false */
    readonly deleteMessages?: boolean
}

/**
 * The account added to or removed from a group conversation, as Fluxer sent it. No automatic user fetch
 *
 * @category Events and collectors
 */
export interface DirectMessageRecipientChange {
    /** Affected private channel */
    readonly channelId: string
    /** Added or removed account */
    readonly userId: string
    /** Public identity of that account at the time of the change, absent when Fluxer's account data is incomplete */
    readonly user?: User
}

/** Latest-message lookup results for the selected private channel IDs.
 * Look in messages for returned IDs and omittedChannelIds for requested IDs missing from the response.
 * A channel returned with null differs from a channel missing from the response. Neither explains why no message was returned
 *
 * @category Users and DMs
 */
export interface DirectMessageLatestMessages<M extends MessageCore = Message> {
    /** Returned entries keyed by requested channel ID. Null is ambiguous and does not prove an empty channel or access denial */
    readonly messages: Readonly<Record<string, M | null>>
    /** Requested IDs omitted by Fluxer, in input order. Omission is distinct from a returned null */
    readonly omittedChannelIds: readonly string[]
}

/**
 * User/private-conversation operation named by safe failure metadata
 *
 * @category Errors
 */
export type UserOperation =
    | "users.fetch"
    | "users.getOrFetch"
    | "users.fetchSelf"
    | "users.fetchProfile"
    | "users.checkTag"
    | "users.get"
    | "directMessages.open"
    | "directMessages.openGroup"
    | "directMessages.fetch"
    | "directMessages.getOrFetch"
    | "directMessages.fetchAll"
    | "directMessages.fetchLatestMessages"
    | "directMessages.get"
    | "directMessages.editGroup"
    | "directMessages.close"
    | "directMessages.removeRecipient"

/** Expected failure from account reads or private-conversation operations.
 * Inspect operation to identify the failed step and outcome before repeating a write. Metadata excludes private
 * input values and upstream bodies. Default API methods return this error in an Err, while Effect methods fail
 * in the typed error channel
 *
 * @category Errors
 */
export class UserOperationError extends FluxerlyError {
    /** Stable failure discriminator */
    readonly _tag = "UserOperationError"
    /** Requested operation */
    readonly operation: UserOperation
    /** Failure category, described by {@link OperationReason} */
    readonly reason: OperationReason
    /** Whether the request may have reached Fluxer, described by {@link OperationOutcome}.
     * Reconcile an unknown group edit, close or recipient removal before repeating it
     */
    readonly outcome: OperationOutcome
    /** HTTP status when received */
    readonly status: number | null
    /** Fluxer's retry delay in milliseconds when available */
    readonly retryAfterMs: number | null
    /** Safe classification of why Fluxer rejected the request, or null when the response could not be classified */
    readonly apiError: ApiErrorDetail | null
    /** Safe explanation of the locally invalid property, or null when no input problem could be identified */
    readonly inputValidation: InputValidationDetail | null
    /** Create the failure from its operation, reason and outcome, with optional status, retry wait, API detail, input detail and cause */
    constructor(options: OperationErrorOptions<UserOperation>) {
        const fields = operationErrorFields(options)
        super(operationErrorText("User", fields), operationErrorSettings("user", fields, options.cause))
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
 * Cancellation in the default API additionally returns CancelledError. Native interruption remains in the Effect cause
 *
 * @category Errors
 */
export type UserOperationFailure = UserOperationError | ClientClosedError
