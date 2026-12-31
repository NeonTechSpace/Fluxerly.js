/**
 * Tolerant decoders for optional discovery metadata sections in `/.well-known/fluxer`.
 * Invariant: Older or minimal self-hosted instances that omit or trim optional sections remain accepted while valid
 * sections are projected to deeply frozen camelCase records.
 */
import type {
    InstanceAgePolicy,
    InstanceAgePolicyGeo,
    InstanceAppPublic,
    InstanceBranding,
    InstanceBuiltInGuildBadge,
    InstanceBuiltInGuildBadgeImages,
    InstanceCaptcha,
    InstanceCommunity,
    InstanceConnectionProvider,
    InstanceDiscoveryGuildBadge,
    InstanceGif,
    InstanceLegal,
    InstanceNotice,
    InstancePush,
    InstanceRegistration,
    InstanceServices,
    InstanceSetup,
    InstanceSso,
    ResolvedInstance,
} from "#sdk/instance"
import { identifier, nullableText, record } from "./decode/primitives.js"

const builtInBadgeKinds = new Set<string>(["verified", "partnered", "discoverable"])

const stringList = (value: unknown): readonly string[] | undefined =>
    Array.isArray(value) && value.every((item) => typeof item === "string") ? Object.freeze([...value]) : undefined

function parseGuildBadges(value: unknown): readonly InstanceDiscoveryGuildBadge[] | undefined {
    if (!Array.isArray(value)) return undefined
    const items: InstanceDiscoveryGuildBadge[] = []
    for (const item of value) {
        if (
            !record(item) ||
            !identifier(item.id) ||
            typeof item.name !== "string" ||
            !nullableText(item.description) ||
            typeof item.asset_url !== "string" ||
            !nullableText(item.href) ||
            (item.position !== undefined && typeof item.position !== "string")
        )
            return undefined
        items.push(
            Object.freeze({
                id: item.id,
                name: item.name,
                description: item.description,
                assetUrl: item.asset_url,
                href: item.href,
                ...(item.position === undefined ? {} : { position: item.position }),
            }),
        )
    }
    return Object.freeze(items)
}

function parseBuiltInBadgeImages(value: unknown): InstanceBuiltInGuildBadgeImages | undefined {
    if (
        !record(value) ||
        !nullableText(value.verified) ||
        !nullableText(value.partnered) ||
        !nullableText(value.discoverable)
    )
        return undefined
    return Object.freeze({
        verified: value.verified,
        partnered: value.partnered,
        discoverable: value.discoverable,
    })
}

function parseHiddenBuiltInBadges(value: unknown): readonly InstanceBuiltInGuildBadge[] | undefined {
    if (!Array.isArray(value)) return undefined
    const result: InstanceBuiltInGuildBadge[] = []
    for (const item of value) {
        if (typeof item !== "string" || !builtInBadgeKinds.has(item)) return undefined
        result.push(item as InstanceBuiltInGuildBadge)
    }
    return Object.freeze(result)
}

function parseNotice(value: unknown): InstanceNotice | null | undefined {
    if (value === null) return null
    if (
        !record(value) ||
        typeof value.id !== "string" ||
        typeof value.message !== "string" ||
        !nullableText(value.url) ||
        !nullableText(value.starts_at) ||
        !nullableText(value.ends_at)
    )
        return undefined
    return Object.freeze({
        id: value.id,
        message: value.message,
        url: value.url,
        startsAt: value.starts_at,
        endsAt: value.ends_at,
    })
}

function parseCaptcha(value: unknown): InstanceCaptcha | undefined {
    if (!record(value) || typeof value.provider !== "string") return undefined
    return Object.freeze({ provider: value.provider })
}

function parseGif(value: unknown): InstanceGif | undefined {
    if (
        !record(value) ||
        typeof value.provider !== "string" ||
        typeof value.display_name !== "string" ||
        typeof value.attribution_required !== "boolean"
    )
        return undefined
    return Object.freeze({
        provider: value.provider,
        displayName: value.display_name,
        attributionRequired: value.attribution_required,
    })
}

function parseSso(value: unknown): InstanceSso | undefined {
    if (
        !record(value) ||
        typeof value.enabled !== "boolean" ||
        typeof value.enforced !== "boolean" ||
        typeof value.username_from_provider !== "boolean" ||
        !nullableText(value.display_name) ||
        !nullableText(value.button_label) ||
        typeof value.redirect_uri !== "string"
    )
        return undefined
    return Object.freeze({
        enabled: value.enabled,
        enforced: value.enforced,
        usernameFromProvider: value.username_from_provider,
        displayName: value.display_name,
        buttonLabel: value.button_label,
        redirectUri: value.redirect_uri,
        ...(typeof value.provider_trait === "string" ? { providerTrait: value.provider_trait } : {}),
        ...(typeof value.available === "boolean" ? { available: value.available } : {}),
    })
}

function parseRegistration(value: unknown): InstanceRegistration | undefined {
    if (!record(value) || typeof value.mode !== "string" || typeof value.admin_registration_urls_enabled !== "boolean")
        return undefined
    return Object.freeze({
        mode: value.mode,
        adminRegistrationUrlsEnabled: value.admin_registration_urls_enabled,
        ...(nullableText(value.pending_approval_message)
            ? { pendingApprovalMessage: value.pending_approval_message }
            : {}),
    })
}

function parseCommunity(value: unknown): InstanceCommunity | undefined {
    if (
        !record(value) ||
        typeof value.single_community !== "boolean" ||
        !nullableText(value.single_community_guild_id) ||
        typeof value.direct_messages_disabled !== "boolean" ||
        typeof value.guild_create_access !== "boolean"
    )
        return undefined
    return Object.freeze({
        singleCommunity: value.single_community,
        singleCommunityGuildId: value.single_community_guild_id,
        directMessagesDisabled: value.direct_messages_disabled,
        ...(typeof value.friends_disabled === "boolean" ? { friendsDisabled: value.friends_disabled } : {}),
        ...(typeof value.personal_notes_enabled === "boolean"
            ? { personalNotesEnabled: value.personal_notes_enabled }
            : {}),
        guildCreateAccess: value.guild_create_access,
    })
}

function parseServices(value: unknown): InstanceServices | undefined {
    if (
        !record(value) ||
        typeof value.gif_enabled !== "boolean" ||
        typeof value.youtube_enabled !== "boolean" ||
        typeof value.bluesky_enabled !== "boolean" ||
        !Array.isArray(value.connection_providers)
    )
        return undefined
    const providers: InstanceConnectionProvider[] = []
    for (const item of value.connection_providers) {
        if (
            !record(item) ||
            typeof item.id !== "string" ||
            typeof item.name !== "string" ||
            !nullableText(item.icon_url)
        )
            return undefined
        providers.push(Object.freeze({ id: item.id, name: item.name, iconUrl: item.icon_url }))
    }
    return Object.freeze({
        gifEnabled: value.gif_enabled,
        youtubeEnabled: value.youtube_enabled,
        blueskyEnabled: value.bluesky_enabled,
        connectionProviders: Object.freeze(providers),
    })
}

function parsePush(value: unknown): InstancePush | undefined {
    if (!record(value) || !nullableText(value.public_vapid_key)) return undefined
    const hashes =
        value.relay_signing_key_hashes === null
            ? null
            : value.relay_signing_key_hashes === undefined
              ? undefined
              : stringList(value.relay_signing_key_hashes)
    return Object.freeze({
        publicVapidKey: value.public_vapid_key,
        ...(typeof value.delivery_mode === "string" ? { deliveryMode: value.delivery_mode } : {}),
        ...(typeof value.event_resolution_path === "string"
            ? { eventResolutionPath: value.event_resolution_path }
            : {}),
        ...(value.external_relay_url === null || typeof value.external_relay_url === "string"
            ? { externalRelayUrl: value.external_relay_url }
            : {}),
        ...(hashes === undefined ? {} : { relaySigningKeyHashes: hashes }),
    })
}

function parseBranding(value: unknown): InstanceBranding | undefined {
    const domains = record(value) ? stringList(value.trusted_domains) : undefined
    if (
        !record(value) ||
        typeof value.product_name !== "string" ||
        !nullableText(value.icon_url) ||
        !nullableText(value.symbol_url) ||
        !nullableText(value.logo_url) ||
        !nullableText(value.wordmark_url) ||
        !nullableText(value.favicon_url) ||
        !nullableText(value.favicon_dark_url) ||
        !nullableText(value.theme_color) ||
        !nullableText(value.status_page_url) ||
        typeof value.status_page_instatus !== "boolean" ||
        !nullableText(value.status_page_incident_history_url) ||
        typeof value.premium_product_name !== "string" ||
        !nullableText(value.premium_info_url) ||
        !nullableText(value.sign_in_backdrop_url) ||
        !nullableText(value.premium_page_color) ||
        !nullableText(value.premium_showcase_expressions_url) ||
        !nullableText(value.premium_showcase_profile_url) ||
        !nullableText(value.premium_showcase_stream_url) ||
        !nullableText(value.premium_showcase_upload_url) ||
        !nullableText(value.custom_css) ||
        !nullableText(value.upload_limit_message) ||
        domains === undefined
    )
        return undefined
    return Object.freeze({
        productName: value.product_name,
        iconUrl: value.icon_url,
        symbolUrl: value.symbol_url,
        logoUrl: value.logo_url,
        wordmarkUrl: value.wordmark_url,
        faviconUrl: value.favicon_url,
        faviconDarkUrl: value.favicon_dark_url,
        themeColor: value.theme_color,
        statusPageUrl: value.status_page_url,
        statusPageInstatus: value.status_page_instatus,
        statusPageFormat:
            value.status_page_format === "fluxer" || value.status_page_format === "instatus"
                ? value.status_page_format
                : value.status_page_format === undefined && value.status_page_instatus
                  ? "instatus"
                  : null,
        statusPageIncidentHistoryUrl: value.status_page_incident_history_url,
        premiumProductName: value.premium_product_name,
        premiumInfoUrl: value.premium_info_url,
        signInBackdropUrl: value.sign_in_backdrop_url,
        premiumPageColor: value.premium_page_color,
        premiumShowcaseExpressionsUrl: value.premium_showcase_expressions_url,
        premiumShowcaseProfileUrl: value.premium_showcase_profile_url,
        premiumShowcaseStreamUrl: value.premium_showcase_stream_url,
        premiumShowcaseUploadUrl: value.premium_showcase_upload_url,
        customCss: value.custom_css,
        uploadLimitMessage: value.upload_limit_message,
        trustedDomains: domains,
    })
}

function parseSetup(value: unknown): InstanceSetup | undefined {
    if (!record(value) || typeof value.configured !== "boolean" || !nullableText(value.admin_url)) return undefined
    return Object.freeze({
        configured: value.configured,
        adminUrl: value.admin_url,
        ...(typeof value.account_identity_locked === "boolean"
            ? { accountIdentityLocked: value.account_identity_locked }
            : {}),
        ...(value.account_identity_lock_reason === null || typeof value.account_identity_lock_reason === "string"
            ? { accountIdentityLockReason: value.account_identity_lock_reason }
            : {}),
        ...(typeof value.setup_token_required === "boolean" ? { setupTokenRequired: value.setup_token_required } : {}),
        ...(value.install_method === null || typeof value.install_method === "string"
            ? { installMethod: value.install_method }
            : {}),
        ...(value.setup_command === null || typeof value.setup_command === "string"
            ? { setupCommand: value.setup_command }
            : {}),
    })
}

function parseLegal(value: unknown): InstanceLegal | undefined {
    if (
        !record(value) ||
        !nullableText(value.terms_url) ||
        !nullableText(value.privacy_url) ||
        !nullableText(value.guidelines_url)
    )
        return undefined
    return Object.freeze({
        termsUrl: value.terms_url,
        privacyUrl: value.privacy_url,
        guidelinesUrl: value.guidelines_url,
    })
}

function parseAppPublic(value: unknown): InstanceAppPublic | undefined {
    if (!record(value) || !record(value.registration) || typeof value.registration.collect_date_of_birth !== "boolean")
        return undefined
    const branding = parseBranding(value.branding)
    const setup = parseSetup(value.setup)
    const legal = parseLegal(value.legal)
    if (!branding || !setup || !legal) return undefined
    return Object.freeze({
        branding,
        setup,
        legal,
        registration: Object.freeze({ collectDateOfBirth: value.registration.collect_date_of_birth }),
    })
}

function parseAgePolicy(value: unknown): InstanceAgePolicy | undefined {
    if (!record(value) || !Array.isArray(value.geos)) return undefined
    const geos: InstanceAgePolicyGeo[] = []
    for (const item of value.geos) {
        if (
            !record(item) ||
            typeof item.country_code !== "string" ||
            !nullableText(item.region_code) ||
            typeof item.action !== "string"
        )
            return undefined
        geos.push(
            Object.freeze({
                countryCode: item.country_code,
                regionCode: item.region_code,
                action: item.action,
            }),
        )
    }
    return Object.freeze({ geos: Object.freeze(geos) })
}

type OptionalDiscoveryFields = Pick<
    ResolvedInstance,
    | "codename"
    | "customBadgesVersion"
    | "guildBadges"
    | "guildBadgesPartial"
    | "builtInGuildBadgeImages"
    | "hiddenBuiltInGuildBadges"
    | "voiceOrigins"
    | "notice"
    | "captcha"
    | "gif"
    | "sso"
    | "registration"
    | "community"
    | "services"
    | "push"
    | "appPublic"
    | "agePolicy"
>

/** Decode optional discovery sections tolerantly so minimal or older self-hosted documents remain valid */
export function parseOptionalDiscoveryFields(value: Record<string, unknown>): OptionalDiscoveryFields {
    const guildBadges = parseGuildBadges(value.guild_badges)
    const builtInGuildBadgeImages = parseBuiltInBadgeImages(value.built_in_guild_badge_images)
    const hiddenBuiltInGuildBadges = parseHiddenBuiltInBadges(value.hidden_built_in_guild_badges)
    const voiceOrigins = stringList(value.voice_origins)
    const notice = value.notice === undefined ? undefined : parseNotice(value.notice)
    const captcha = parseCaptcha(value.captcha)
    const gif = parseGif(value.gif)
    const sso = parseSso(value.sso)
    const registration = parseRegistration(value.registration)
    const community = parseCommunity(value.community)
    const services = parseServices(value.services)
    const push = parsePush(value.push)
    const appPublic = parseAppPublic(value.app_public)
    const agePolicy = parseAgePolicy(value.age_policy)
    return {
        ...(typeof value.codename === "string" ? { codename: value.codename } : {}),
        ...(typeof value.custom_badges_version === "string"
            ? { customBadgesVersion: value.custom_badges_version }
            : {}),
        ...(guildBadges === undefined ? {} : { guildBadges }),
        ...(typeof value.guild_badges_partial === "boolean" ? { guildBadgesPartial: value.guild_badges_partial } : {}),
        ...(builtInGuildBadgeImages === undefined ? {} : { builtInGuildBadgeImages }),
        ...(hiddenBuiltInGuildBadges === undefined ? {} : { hiddenBuiltInGuildBadges }),
        ...(voiceOrigins === undefined ? {} : { voiceOrigins }),
        ...(notice === undefined ? {} : { notice }),
        ...(captcha === undefined ? {} : { captcha }),
        ...(gif === undefined ? {} : { gif }),
        ...(sso === undefined ? {} : { sso }),
        ...(registration === undefined ? {} : { registration }),
        ...(community === undefined ? {} : { community }),
        ...(services === undefined ? {} : { services }),
        ...(push === undefined ? {} : { push }),
        ...(appPublic === undefined ? {} : { appPublic }),
        ...(agePolicy === undefined ? {} : { agePolicy }),
    }
}
