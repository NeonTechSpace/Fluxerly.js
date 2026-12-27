/**
 * Decoders for Fluxer's GET /users/@me (UserPrivateResponse): A frozen SelfUser for the bot token and a frozen OAuthUser
 * for a user's access token.
 * Invariant: Public User checks stay strict. SelfUser keeps private fields tolerant for older servers, and OAuthUser
 * never carries a field that Fluxer fills with a placeholder for access tokens
 */
import type { OAuthUser } from "#sdk/oauth"
import type { PendingBulkMessageDeletion, SelfUser, UserAuthenticatorType, UserPremiumType } from "#sdk/users"
import { decodeUser } from "./user.js"
import { nullableText, record, safeInteger as integer } from "./primitives.js"

const stringList = (value: unknown): readonly string[] | undefined =>
    Array.isArray(value) && value.every((item) => typeof item === "string") ? Object.freeze([...value]) : undefined

const premiumTypeValue = (value: unknown): value is UserPremiumType => value === 0 || value === 1 || value === 2

const authenticatorTypesValue = (value: unknown): readonly UserAuthenticatorType[] | undefined =>
    Array.isArray(value) && value.every((item) => item === 0 || item === 2)
        ? Object.freeze([...(value as UserAuthenticatorType[])])
        : undefined

function decodePendingDeletion(value: unknown): PendingBulkMessageDeletion | null | undefined {
    if (value === null) return null
    if (
        !record(value) ||
        typeof value.scheduled_at !== "string" ||
        !integer(value.channel_count) ||
        !integer(value.message_count)
    )
        return undefined
    return Object.freeze({
        scheduledAt: value.scheduled_at,
        channelCount: value.channel_count,
        messageCount: value.message_count,
    })
}

function decodeSelfAccountFields(value: Record<string, unknown>) {
    const acls = stringList(value.acls)
    const traits = stringList(value.traits)
    const authenticatorTypes = authenticatorTypesValue(value.authenticator_types)
    const requiredActions = stringList(value.required_actions)
    const pendingBulkMessageDeletion =
        value.pending_bulk_message_deletion === undefined
            ? undefined
            : decodePendingDeletion(value.pending_bulk_message_deletion)
    return {
        ...(typeof value.is_staff === "boolean" ? { isStaff: value.is_staff } : {}),
        ...(acls === undefined ? {} : { acls }),
        ...(traits === undefined ? {} : { traits }),
        ...(value.email === null || typeof value.email === "string" ? { email: value.email } : {}),
        ...(typeof value.email_bounced === "boolean" ? { emailBounced: value.email_bounced } : {}),
        ...(typeof value.has_verified_phone === "boolean" ? { hasVerifiedPhone: value.has_verified_phone } : {}),
        ...(value.bio === null || typeof value.bio === "string" ? { bio: value.bio } : {}),
        ...(value.pronouns === null || typeof value.pronouns === "string" ? { pronouns: value.pronouns } : {}),
        ...(value.accent_color === null || integer(value.accent_color) ? { accentColor: value.accent_color } : {}),
        ...(value.timezone === null || typeof value.timezone === "string" ? { timezone: value.timezone } : {}),
        ...(integer(value.timezone_privacy_flags) ? { timezonePrivacyFlags: value.timezone_privacy_flags } : {}),
        ...(value.banner === null || typeof value.banner === "string" ? { banner: value.banner } : {}),
        ...(value.banner_color === null || integer(value.banner_color) ? { bannerColor: value.banner_color } : {}),
        ...(typeof value.mfa_enabled === "boolean" ? { mfaEnabled: value.mfa_enabled } : {}),
        ...(authenticatorTypes === undefined ? {} : { authenticatorTypes }),
        ...(typeof value.verified === "boolean" ? { verified: value.verified } : {}),
        ...(typeof value.account_limited === "boolean" ? { accountLimited: value.account_limited } : {}),
        ...(requiredActions === undefined ? {} : { requiredActions }),
        ...(pendingBulkMessageDeletion === undefined ? {} : { pendingBulkMessageDeletion }),
    }
}

function decodeSelfPremiumFields(value: Record<string, unknown>) {
    const hiddenProfileBadges = stringList(value.hidden_profile_badges)
    return {
        ...(value.premium_type === null || premiumTypeValue(value.premium_type)
            ? { premiumType: value.premium_type }
            : {}),
        ...(value.premium_since === null || typeof value.premium_since === "string"
            ? { premiumSince: value.premium_since }
            : {}),
        ...(value.premium_until === null || typeof value.premium_until === "string"
            ? { premiumUntil: value.premium_until }
            : {}),
        ...(typeof value.premium_will_cancel === "boolean" ? { premiumWillCancel: value.premium_will_cancel } : {}),
        ...(value.premium_billing_cycle === null || typeof value.premium_billing_cycle === "string"
            ? { premiumBillingCycle: value.premium_billing_cycle }
            : {}),
        ...(value.premium_lifetime_sequence === null || integer(value.premium_lifetime_sequence)
            ? { premiumLifetimeSequence: value.premium_lifetime_sequence }
            : {}),
        ...(value.premium_grace_ends_at === null || typeof value.premium_grace_ends_at === "string"
            ? { premiumGraceEndsAt: value.premium_grace_ends_at }
            : {}),
        ...(typeof value.premium_discriminator === "boolean"
            ? { premiumDiscriminator: value.premium_discriminator }
            : {}),
        ...(hiddenProfileBadges === undefined ? {} : { hiddenProfileBadges }),
        ...(typeof value.premium_badge_hidden === "boolean" ? { premiumBadgeHidden: value.premium_badge_hidden } : {}),
        ...(typeof value.premium_badge_masked === "boolean" ? { premiumBadgeMasked: value.premium_badge_masked } : {}),
        ...(typeof value.premium_badge_timestamp_hidden === "boolean"
            ? { premiumBadgeTimestampHidden: value.premium_badge_timestamp_hidden }
            : {}),
        ...(typeof value.premium_badge_sequence_hidden === "boolean"
            ? { premiumBadgeSequenceHidden: value.premium_badge_sequence_hidden }
            : {}),
        ...(typeof value.premium_purchase_disabled === "boolean"
            ? { premiumPurchaseDisabled: value.premium_purchase_disabled }
            : {}),
        ...(typeof value.premium_enabled_override === "boolean"
            ? { premiumEnabledOverride: value.premium_enabled_override }
            : {}),
        ...(typeof value.premium_perks_disabled === "boolean"
            ? { premiumPerksDisabled: value.premium_perks_disabled }
            : {}),
        ...(typeof value.operator_pass_badge_hidden === "boolean"
            ? { operatorPassBadgeHidden: value.operator_pass_badge_hidden }
            : {}),
        ...(typeof value.operator_pass_badge_timestamp_hidden === "boolean"
            ? { operatorPassBadgeTimestampHidden: value.operator_pass_badge_timestamp_hidden }
            : {}),
        ...(typeof value.operator_pass_badge_count_hidden === "boolean"
            ? { operatorPassBadgeCountHidden: value.operator_pass_badge_count_hidden }
            : {}),
        ...(value.operator_pass_since === null || typeof value.operator_pass_since === "string"
            ? { operatorPassSince: value.operator_pass_since }
            : {}),
    }
}

function decodeSelfComplianceFields(value: Record<string, unknown>) {
    return {
        ...(value.password_last_changed_at === null || typeof value.password_last_changed_at === "string"
            ? { passwordLastChangedAt: value.password_last_changed_at }
            : {}),
        ...(value.last_voice_activity_sharing_change_at === null ||
        typeof value.last_voice_activity_sharing_change_at === "string"
            ? { lastVoiceActivitySharingChangeAt: value.last_voice_activity_sharing_change_at }
            : {}),
        ...(typeof value.nsfw_allowed === "boolean" ? { nsfwAllowed: value.nsfw_allowed } : {}),
        ...(typeof value.has_dismissed_premium_onboarding === "boolean"
            ? { hasDismissedPremiumOnboarding: value.has_dismissed_premium_onboarding }
            : {}),
        ...(typeof value.has_ever_purchased === "boolean" ? { hasEverPurchased: value.has_ever_purchased } : {}),
        ...(typeof value.has_unread_gift_inventory === "boolean"
            ? { hasUnreadGiftInventory: value.has_unread_gift_inventory }
            : {}),
        ...(integer(value.unread_gift_inventory_count)
            ? { unreadGiftInventoryCount: value.unread_gift_inventory_count }
            : {}),
        ...(typeof value.mature_content_unlocked === "boolean"
            ? { matureContentUnlocked: value.mature_content_unlocked }
            : {}),
        ...(value.terms_agreed_at === null || typeof value.terms_agreed_at === "string"
            ? { termsAgreedAt: value.terms_agreed_at }
            : {}),
        ...(value.privacy_agreed_at === null || typeof value.privacy_agreed_at === "string"
            ? { privacyAgreedAt: value.privacy_agreed_at }
            : {}),
        ...(typeof value.claimed === "boolean" ? { claimed: value.claimed } : {}),
        ...(typeof value.account_tier === "string" ? { accountTier: value.account_tier } : {}),
        ...(value.verification_need === null || typeof value.verification_need === "string"
            ? { verificationNeed: value.verification_need }
            : {}),
        ...(typeof value.has_password === "boolean" ? { hasPassword: value.has_password } : {}),
        ...(typeof value.date_of_birth_required === "boolean"
            ? { dateOfBirthRequired: value.date_of_birth_required }
            : {}),
        ...(typeof value.date_of_birth_skippable === "boolean"
            ? { dateOfBirthSkippable: value.date_of_birth_skippable }
            : {}),
        ...(typeof value.has_age_range === "boolean" ? { hasAgeRange: value.has_age_range } : {}),
        ...(typeof value.profile_restricted === "boolean" ? { profileRestricted: value.profile_restricted } : {}),
    }
}

/** Decode GET /users/@me for a bot token into a frozen SelfUser while keeping all private fields tolerant */
export function decodeSelfUser(value: unknown): SelfUser | undefined {
    const base = decodeUser(value)
    if (!base || !record(value)) return undefined
    // Guard against malformed nullable strings if supplied with invalid types on critical identity fields
    if (value.email !== undefined && !nullableText(value.email)) return undefined
    return Object.freeze({
        ...base,
        ...decodeSelfAccountFields(value),
        ...decodeSelfPremiumFields(value),
        ...decodeSelfComplianceFields(value),
    })
}

/**
 * Decode GET /users/@me for a user's access token into a frozen OAuthUser. Fluxer answers with the whole
 * UserPrivateResponse, but stripBearerSensitiveFields overwrites or drops every private field except the ones read here
 * (fluxer_api/src/api/user/services/UserAccountRequestService.ts:170-183, 514-559 at 6aa78b49). The two it leaves alone,
 * has_verified_phone and required_actions, are deprecated constants, so they are left out as well.
 * Without the email scope Fluxer sends email null and verified false, so verified counts only beside an address.
 * Deliberate difference from Fluxer's docs: They still list premium_type as null for access tokens
 * (fluxer_docs/src/content/docs/http-api/users.mdx:114, note 1), but the server sends the real value since 32ecdb0e.
 * Older servers send null
 */
export function decodeOAuthUser(value: unknown): OAuthUser | undefined {
    const base = decodeUser(value)
    if (
        !base ||
        !record(value) ||
        !nullableText(value.email) ||
        typeof value.verified !== "boolean" ||
        !nullableText(value.bio) ||
        !nullableText(value.pronouns) ||
        !(value.accent_color === null || integer(value.accent_color)) ||
        !nullableText(value.banner) ||
        !(value.banner_color === null || integer(value.banner_color))
    )
        return undefined
    return Object.freeze({
        ...base,
        email: value.email,
        ...(value.email === null ? {} : { verified: value.verified }),
        bio: value.bio,
        pronouns: value.pronouns,
        accentColor: value.accent_color,
        banner: value.banner,
        bannerColor: value.banner_color,
        premiumType: premiumTypeValue(value.premium_type) ? value.premium_type : null,
    })
}
