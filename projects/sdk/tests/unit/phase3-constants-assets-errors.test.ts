import { expect, test } from "vitest"
import { apiErrorDetail, apiErrorHint, apiErrorMappings, validationErrorMappings } from "../../src/api-errors.js"
import {
    AssetFormats,
    AssetQualities,
    AssetUrlError,
    assets,
    ChannelType,
    ConnectionTypes,
    ConnectionVisibilityFlags,
    GiftDurationTypes,
    GuildContentWarningLevels,
    GuildExplicitContentFilters,
    GuildFeatures,
    GuildMemberProfileFlags,
    GuildMfaLevels,
    GuildNsfwLevels,
    GuildSplashCardAlignments,
    GuildVerificationLevels,
    UserAuthenticatorTypes,
    UserPremiumTypes,
} from "../../src/index.js"
import { decodeGuildChannel } from "../../src/internal/channel-decode.js"

test("exports all Phase 3 domain constant tables and ChannelType DM variants", () => {
    expect(ChannelType.DM).toBe(1)
    expect(ChannelType.GroupDM).toBe(3)
    expect(GuildFeatures.Verified).toBe("VERIFIED")
    expect(GuildFeatures.Partnered).toBe("PARTNERED")
    expect(GuildFeatures.Discoverable).toBe("DISCOVERABLE")
    expect(GuildVerificationLevels).toEqual({ None: 0, Low: 1, Medium: 2, High: 3 })
    expect(GuildMfaLevels).toEqual({ None: 0, Elevated: 1 })
    expect(GuildNsfwLevels).toEqual({ Safe: 0, AgeRestricted: 3 })
    expect(GuildExplicitContentFilters).toEqual({ Disabled: 0, MembersWithoutRoles: 1, AllMembers: 2 })
    expect(GuildContentWarningLevels).toEqual({ Inherit: 0, ContentWarning: 1 })
    expect(GuildSplashCardAlignments).toEqual({ Center: 0, Left: 1, Right: 2 })
    expect(UserPremiumTypes).toEqual({ None: 0, Subscription: 1, Lifetime: 2 })
    expect(ConnectionTypes).toEqual({ Bluesky: "bsky", Domain: "domain", OAuth: "oauth" })
    expect(ConnectionVisibilityFlags).toEqual({ Everyone: 1, Friends: 2, MutualGuilds: 4 })
    expect(UserAuthenticatorTypes).toEqual({ Totp: 0, WebAuthn: 2 })
    expect(GiftDurationTypes).toEqual({ Days: "days", Weeks: "weeks", Months: "months", Years: "years" })
    expect(AssetQualities).toEqual({ Low: "low", High: "high", Lossless: "lossless", Auto: "auto" })

    // ChannelType.DM and ChannelType.GroupDM are excluded from GuildChannel decoders
    expect(decodeGuildChannel({ id: "10", guild_id: "20", type: ChannelType.DM, name: "dm" })).toBeUndefined()
    expect(decodeGuildChannel({ id: "10", guild_id: "20", type: ChannelType.GroupDM, name: "group" })).toBeUndefined()
})

test("builds quality, download and all four new CDN asset helper URLs and validates inputs", () => {
    expect(
        assets.avatar(
            { id: "30", avatar: "abc_123" },
            { format: AssetFormats.Webp, quality: AssetQualities.High, download: true },
        ),
    ).toBe("https://fluxerusercontent.com/avatars/30/abc_123.webp?quality=high&download=true")

    expect(
        assets.displayMemberBanner(
            { user: { id: "30" }, profile: { banner: "userban" } },
            { guildId: "20", userId: "30", banner: "a_memberban", profileFlags: 0 },
            { quality: AssetQualities.Lossless },
        ),
    ).toBe("https://fluxerusercontent.com/guilds/20/users/30/banners/a_memberban.webp?quality=lossless")
    expect(
        assets.displayMemberBanner(
            { user: { id: "30" }, profile: { banner: "userban" } },
            { guildId: "20", userId: "30", banner: "a_memberban", profileFlags: 0 },
            { animated: true, quality: AssetQualities.Lossless },
        ),
    ).toBe("https://fluxerusercontent.com/guilds/20/users/30/banners/a_memberban.webp?animated=true&quality=lossless")
    expect(
        assets.displayMemberBanner(
            { user: { id: "30" }, profile: { banner: "userban" } },
            { guildId: "20", userId: "30", banner: null, profileFlags: 0 },
        ),
    ).toBe("https://fluxerusercontent.com/banners/30/userban.webp")
    expect(
        assets.displayMemberBanner(
            { user: { id: "30" }, profile: { banner: "userban" } },
            { guildId: "20", userId: "30", banner: null, profileFlags: GuildMemberProfileFlags.BannerUnset },
        ),
    ).toBeNull()
    expect(
        assets.displayMemberBanner(
            { user: { id: "30" }, profile: { banner: null } },
            { guildId: "20", userId: "30", banner: null, profileFlags: 0 },
        ),
    ).toBeNull()

    expect(assets.directMessageIcon({ id: "700", icon: "icon_hash" }, { download: false })).toBe(
        "https://fluxerusercontent.com/icons/700/icon_hash.webp?download=false",
    )
    expect(assets.directMessageIcon({ id: "700", icon: null })).toBeNull()

    expect(assets.webhookAvatar({ id: "800", avatar: "hook_av" }, { quality: AssetQualities.Low })).toBe(
        "https://fluxerusercontent.com/avatars/800/hook_av.webp?quality=low",
    )
    expect(assets.webhookAvatar({ id: "800", avatar: null })).toBeNull()

    expect(assets.profileBadge({ asset: "staff_v1", assetUrl: null, smallAsset: "staff_v1_sm" })).toBe(
        "https://fluxerstatic.com/badges/staff_v1.webp",
    )
    expect(
        assets.profileBadge(
            { asset: "staff_v1", assetUrl: null, smallAsset: "staff_v1_sm" },
            { small: true, format: AssetFormats.Png },
        ),
    ).toBe("https://fluxerstatic.com/badges/staff_v1_sm.png")
    expect(assets.profileBadge({ asset: "staff_v1", assetUrl: null }, { small: true })).toBe(
        "https://fluxerstatic.com/badges/staff_v1.webp",
    )
    expect(assets.profileBadge({ asset: null, assetUrl: "https://cdn.example/custom-badge.webp" })).toBe(
        "https://cdn.example/custom-badge.webp",
    )

    for (const invalidCall of [
        () => assets.avatar({ id: "30", avatar: "abc" }, { quality: "medium" as never }),
        () => assets.avatar({ id: "30", avatar: "abc" }, { download: "true" as never }),
        () => assets.profileBadge({ asset: "../evil", assetUrl: null }),
        () => assets.profileBadge({ asset: "ok", assetUrl: null }, { small: "yes" as never }),
    ])
        expect(invalidCall).toThrow(AssetUrlError)
})

test("maps Phase 3 API and validation error codes, removes stale codes and preserves HTTP 423 lock hints", () => {
    // Deleted stale codes are no longer recognized
    expect(apiErrorDetail({ code: "APPLICATION_NOT_OWNED" })).toBeNull()
    expect(apiErrorDetail({ code: "ATTACHMENT_FIELDS_REQUIRED" })).toBeNull()
    expect(Object.hasOwn(validationErrorMappings, "CANNOT_SEND_EMPTY_MESSAGE")).toBe(false)
    const staleValidation = apiErrorDetail({
        code: "INVALID_FORM_BODY",
        errors: [{ path: "content", code: "CANNOT_SEND_EMPTY_MESSAGE" }],
    })
    expect(staleValidation?.validationErrors?.[0]?.explanation).toContain("does not describe")

    // Newly mapped API codes resolve with explanations and hints
    for (const providerCode of [
        "UNKNOWN_GIFT_CODE",
        "GENERAL_ERROR",
        "DISCOVERY_NOT_DISCOVERABLE",
        "BOTS_CANNOT_CREATE_GUILDS",
        "CALL_ALREADY_EXISTS",
        "GROUP_DM_RECIPIENTS_NOT_ADDABLE",
        "INVALID_CHANNEL_TYPE_FOR_CALL",
        "MAX_PINNED_THREADS_IN_FORUM",
        "WEBHOOK_FORUM_TARGET_CONFLICT",
        "SEARCH_INDEX_NOT_READY",
    ] as const) {
        expect(Object.hasOwn(apiErrorMappings, providerCode)).toBe(true)
        const detail = apiErrorDetail({ code: providerCode })
        expect(detail).not.toBeNull()
        expect(apiErrorHint(detail, 400)).toEqual(expect.stringMatching(/\S/))
    }

    // GENERAL_ERROR preserves HTTP 423 lock hint with retryAfterMs
    const lockedHint = apiErrorHint(apiErrorDetail({ code: "GENERAL_ERROR" }), 423, "bot", { retryAfterMs: 1500 })
    expect(lockedHint).toContain("1500 ms")

    // Newly mapped validation error codes classify cleanly inside INVALID_FORM_BODY
    const formDetail = apiErrorDetail({
        code: "INVALID_FORM_BODY",
        errors: [
            { path: "recipients", code: "CANNOT_ADD_YOURSELF_TO_GROUP_DM" },
            { path: "parent_id", code: "CATEGORIES_CANNOT_HAVE_PARENTS" },
            { path: "audit_reason", code: "INVALID_AUDIT_LOG_REASON" },
            { path: "sections.0.roles.2.id", code: "SELF_ASSIGNABLE_ROLE_MANAGED" },
            { path: "sections.1.required_role_ids", code: "SELF_ASSIGNABLE_ROLE_ABOVE_EDITOR" },
        ],
    })
    expect(formDetail?.validationErrors).toEqual([
        {
            path: "recipients",
            providerCode: "CANNOT_ADD_YOURSELF_TO_GROUP_DM",
            explanation: validationErrorMappings.CANNOT_ADD_YOURSELF_TO_GROUP_DM,
        },
        {
            path: "parent_id",
            providerCode: "CATEGORIES_CANNOT_HAVE_PARENTS",
            explanation: validationErrorMappings.CATEGORIES_CANNOT_HAVE_PARENTS,
        },
        {
            path: "audit_reason",
            providerCode: "INVALID_AUDIT_LOG_REASON",
            explanation: validationErrorMappings.INVALID_AUDIT_LOG_REASON,
        },
        {
            path: "sections.0.roles.2.id",
            providerCode: "SELF_ASSIGNABLE_ROLE_MANAGED",
            explanation: validationErrorMappings.SELF_ASSIGNABLE_ROLE_MANAGED,
        },
        {
            path: "sections.1.required_role_ids",
            providerCode: "SELF_ASSIGNABLE_ROLE_ABOVE_EDITOR",
            explanation: validationErrorMappings.SELF_ASSIGNABLE_ROLE_ABOVE_EDITOR,
        },
    ])
})
