import type { AssetHelpers } from "./assets.js"
import type { RequestOptions } from "./client.js"
import type { LinkHelpers } from "./helpers.js"

/**
 * Connect a client to a selected Fluxer server instead of the hosted default.
 * Omit the whole option to use hosted Fluxer.
 * When an operation first needs service addresses, the SDK reads `/.well-known/fluxer` from that server without credentials.
 * It retains the resolved endpoints for this client's lifetime without background refresh
 *
 * Select only a trusted instance, since its advertised API and gateway origins can receive this client's credential.
 * Discovery follows at most three validated unauthenticated redirects.
 * Requests that send credentials do not follow redirects
 *
 * @category Options
 */
export interface InstanceOptions {
    /** Absolute HTTPS root URL that publishes `/.well-known/fluxer`, such as https://fluxer.example.
     * A path beyond /, query, fragment or embedded credentials is invalid.
     * HTTP requires allowInsecure, and omitting the whole instance option selects hosted Fluxer
     */
    readonly url: string
    /** Permit HTTP and WS endpoints only for an explicitly selected local or self-hosted instance. Defaults to false */
    readonly allowInsecure?: boolean
}

/** Where the selected Fluxer instance hosts its services, validated from its discovery document.
 * Services may use different origins, which selecting that instance trusts
 *
 * @category Client and lifecycle
 */
export interface InstanceEndpoints {
    /** Public HTTP API base. The SDK appends its documented `/v1` route once, preserving any advertised prefix */
    readonly apiPublic: string
    /** Gateway WebSocket base. The SDK adds its required protocol query without deriving another host */
    readonly gateway: string
    /** Public media base for instance-specific generated asset URLs */
    readonly media: string
    /** Static CDN base for instance-specific generated default-asset URLs */
    readonly staticCdn: string
    /** Web application base for instance-specific generated navigation and installation links */
    readonly webapp: string
    /** Invite base for instance-specific invite and vanity URLs */
    readonly invite: string
    /** Base URL for authenticated API requests when advertised by discovery */
    readonly api?: string
    /** Base URL for client API requests when advertised by discovery. Instances that proxy attachments through the API build
     * attachment URLs from it, so attachment downloads trust it with the bot token as they trust apiPublic
     */
    readonly apiClient?: string
    /** Base URL that desktop clients use for API requests when advertised by discovery */
    readonly apiTransport?: string
    /** Base URL for proxied attachment and preview uploads when advertised by discovery */
    readonly uploadRelay?: string
    /** Base URL for the marketing website when advertised by discovery */
    readonly marketing?: string
    /** Base URL for the documentation website when advertised by discovery */
    readonly docs?: string
    /** Base URL for the admin panel when advertised by discovery */
    readonly admin?: string
    /** Base URL for gift links when advertised by discovery */
    readonly gift?: string
}

/**
 * Built-in community badge kind controlled by instance discovery settings
 *
 * @category Client and lifecycle
 */
export type InstanceBuiltInGuildBadge = "verified" | "partnered" | "discoverable"

/**
 * Custom image overrides advertised by discovery for built-in community badges
 *
 * @category Client and lifecycle
 */
export interface InstanceBuiltInGuildBadgeImages {
    /** URL of the verified community badge image, or null to use built-in artwork */
    readonly verified: string | null
    /** URL of the partnered community badge image, or null to use built-in artwork */
    readonly partnered: string | null
    /** URL of the discoverable community badge image, or null to use built-in artwork */
    readonly discoverable: string | null
}

/**
 * One custom community badge included inline in the instance discovery document
 *
 * @category Client and lifecycle
 */
export interface InstanceDiscoveryGuildBadge {
    /** Decimal badge ID, as listed in Guild.badgeIds */
    readonly id: string
    /** Badge name */
    readonly name: string
    /** Text shown under the name, or null when absent */
    readonly description: string | null
    /** URL of the badge image */
    readonly assetUrl: string
    /** URL the badge links to, or null when absent */
    readonly href: string | null
    /** Display position as a decimal string when supplied by discovery */
    readonly position?: string
}

/**
 * Administrator notice announced in instance discovery, such as planned maintenance
 *
 * @category Client and lifecycle
 */
export interface InstanceNotice {
    /** Identifier that changes whenever the notice text changes */
    readonly id: string
    /** Notice text written by the instance administrator */
    readonly message: string
    /** Optional link shown with the notice, or null when absent */
    readonly url: string | null
    /** ISO 8601 start time, or null when active immediately */
    readonly startsAt: string | null
    /** ISO 8601 end time, or null when the notice has no scheduled end */
    readonly endsAt: string | null
}

/**
 * CAPTCHA configuration advertised in instance discovery
 *
 * @category Client and lifecycle
 */
export interface InstanceCaptcha {
    /** CAPTCHA provider name, such as none or altcha */
    readonly provider: string
}

/**
 * GIF provider metadata advertised in instance discovery
 *
 * @category Client and lifecycle
 */
export interface InstanceGif {
    /** Stable machine identifier of the active GIF provider */
    readonly provider: string
    /** Human-readable provider name */
    readonly displayName: string
    /** Whether clients must show provider attribution */
    readonly attributionRequired: boolean
}

/**
 * Single sign-on configuration advertised in instance discovery
 *
 * @category Client and lifecycle
 */
export interface InstanceSso {
    /** Whether SSO is enabled for this instance */
    readonly enabled: boolean
    /** Whether SSO is required for all accounts */
    readonly enforced: boolean
    /** Whether SSO sign-ins set the username from the provider */
    readonly usernameFromProvider: boolean
    /** Display name of the SSO provider, or null when absent */
    readonly displayName: string | null
    /** Custom SSO sign-in button label, or null for the default label */
    readonly buttonLabel: string | null
    /** OAuth redirect URI configured for SSO */
    readonly redirectUri: string
    /** Account trait marking SSO-linked accounts when advertised */
    readonly providerTrait?: string
    /** Whether an SSO provider is configured when advertised */
    readonly available?: boolean
}

/**
 * Public account registration policy advertised in instance discovery
 *
 * @category Client and lifecycle
 */
export interface InstanceRegistration {
    /** Public registration mode, such as open, approval or closed */
    readonly mode: string
    /** Whether admin-issued registration URLs are accepted */
    readonly adminRegistrationUrlsEnabled: boolean
    /** Plain text to show while a new account awaits administrator approval.
     * Null selects the default notice. Omitted if discovery leaves the field out or supplies an invalid value
     */
    readonly pendingApprovalMessage?: string | null
}

/**
 * Community topology and direct-message policy advertised in instance discovery
 *
 * @category Client and lifecycle
 */
export interface InstanceCommunity {
    /** Whether this instance runs in single-community mode */
    readonly singleCommunity: boolean
    /** Stock community ID when single-community mode is enabled, or null otherwise */
    readonly singleCommunityGuildId: string | null
    /** Whether direct messages are disabled instance-wide */
    readonly directMessagesDisabled: boolean
    /** Whether friend requests are disabled instance-wide when advertised */
    readonly friendsDisabled?: boolean
    /** Whether personal notes are enabled when advertised */
    readonly personalNotesEnabled?: boolean
    /** Whether ordinary accounts may create communities */
    readonly guildCreateAccess: boolean
}

/**
 * External OAuth or OpenID Connect connection provider advertised in instance discovery
 *
 * @category Client and lifecycle
 */
export interface InstanceConnectionProvider {
    /** Provider identifier */
    readonly id: string
    /** Display name of the provider */
    readonly name: string
    /** Provider icon URL, or null when absent */
    readonly iconUrl: string | null
}

/**
 * Optional third-party integrations advertised in instance discovery
 *
 * @category Client and lifecycle
 */
export interface InstanceServices {
    /** Whether the GIF picker is enabled */
    readonly gifEnabled: boolean
    /** Whether YouTube link enrichment is enabled */
    readonly youtubeEnabled: boolean
    /** Whether Bluesky profile connections are enabled */
    readonly blueskyEnabled: boolean
    /** OAuth and OpenID Connect providers available for profile connections */
    readonly connectionProviders: readonly InstanceConnectionProvider[]
}

/**
 * Push notification settings advertised in instance discovery
 *
 * @category Client and lifecycle
 */
export interface InstancePush {
    /** VAPID public key for web push notifications, or null when absent */
    readonly publicVapidKey: string | null
    /** Delivery mode such as direct, external_relay or hybrid when advertised */
    readonly deliveryMode?: string
    /** API path used to resolve push event payloads when advertised */
    readonly eventResolutionPath?: string
    /** External push relay URL, or null when absent */
    readonly externalRelayUrl?: string | null
    /** Signing key hashes trusted for the external push relay, or null when absent */
    readonly relaySigningKeyHashes?: readonly string[] | null
}

/**
 * Public branding settings advertised under app_public in instance discovery
 *
 * @category Client and lifecycle
 */
export interface InstanceBranding {
    /** Public product name shown by client applications */
    readonly productName: string
    /** Full application icon URL, or null */
    readonly iconUrl: string | null
    /** Compact application symbol URL, or null */
    readonly symbolUrl: string | null
    /** Application logo URL, or null */
    readonly logoUrl: string | null
    /** Application wordmark URL, or null */
    readonly wordmarkUrl: string | null
    /** Browser favicon URL, or null */
    readonly faviconUrl: string | null
    /** Dark-theme browser favicon URL, or null */
    readonly faviconDarkUrl: string | null
    /** Browser theme color, or null */
    readonly themeColor: string | null
    /** Public status page URL, or null */
    readonly statusPageUrl: string | null
    /** Whether the status page uses Instatus */
    readonly statusPageInstatus: boolean
    /** What the status page serves for programs: fluxer for /api/summary.json, instatus for an Instatus style /summary.json
     * only, or null when neither is known to work. For an older server it follows statusPageInstatus
     */
    readonly statusPageFormat: "fluxer" | "instatus" | null
    /** Public incident history URL, or null */
    readonly statusPageIncidentHistoryUrl: string | null
    /** Display name of the premium tier */
    readonly premiumProductName: string
    /** URL describing the premium tier, or null */
    readonly premiumInfoUrl: string | null
    /** Sign-in backdrop image URL, or null */
    readonly signInBackdropUrl: string | null
    /** Hex color used on the premium page, or null */
    readonly premiumPageColor: string | null
    /** Premium showcase expressions image URL, or null */
    readonly premiumShowcaseExpressionsUrl: string | null
    /** Premium showcase profile image URL, or null */
    readonly premiumShowcaseProfileUrl: string | null
    /** Premium showcase stream image URL, or null */
    readonly premiumShowcaseStreamUrl: string | null
    /** Premium showcase upload image URL, or null */
    readonly premiumShowcaseUploadUrl: string | null
    /** Custom stylesheet applied on self-hosted instances, or null */
    readonly customCss: string | null
    /** Custom Markdown note shown for oversized uploads, or null */
    readonly uploadLimitMessage: string | null
    /** Extra trusted domain hostnames or wildcard patterns */
    readonly trustedDomains: readonly string[]
}

/**
 * Initial self-hosted setup state advertised under app_public in instance discovery
 *
 * @category Client and lifecycle
 */
export interface InstanceSetup {
    /** Whether initial administrator setup is complete */
    readonly configured: boolean
    /** Admin panel URL to continue setup, or null */
    readonly adminUrl: string | null
    /** Whether the sign-in method is locked, present while not yet configured */
    readonly accountIdentityLocked?: boolean
    /** Reason the sign-in method is locked, or null while unlocked */
    readonly accountIdentityLockReason?: string | null
    /** Whether registration requires a setup token, present while not yet configured */
    readonly setupTokenRequired?: boolean
    /** Detected installation method, or null when unknown */
    readonly installMethod?: string | null
    /** Terminal command that prints the setup token, or null when unknown */
    readonly setupCommand?: string | null
}

/**
 * Legal and policy links advertised under app_public in instance discovery
 *
 * @category Client and lifecycle
 */
export interface InstanceLegal {
    /** Terms of service URL, or null */
    readonly termsUrl: string | null
    /** Privacy policy URL, or null */
    readonly privacyUrl: string | null
    /** Community guidelines URL, or null */
    readonly guidelinesUrl: string | null
}

/**
 * Public registration field policy advertised under app_public in instance discovery
 *
 * @category Client and lifecycle
 */
export interface InstanceAppPublicRegistration {
    /** Whether public registration collects and validates date of birth */
    readonly collectDateOfBirth: boolean
}

/**
 * Public web application metadata advertised under app_public in instance discovery
 *
 * @category Client and lifecycle
 */
export interface InstanceAppPublic {
    /** Public branding configuration */
    readonly branding: InstanceBranding
    /** Initial setup state */
    readonly setup: InstanceSetup
    /** Legal and policy links */
    readonly legal: InstanceLegal
    /** Registration field collection policy */
    readonly registration: InstanceAppPublicRegistration
}

/**
 * One regional age-policy entry advertised in instance discovery
 *
 * @category Client and lifecycle
 */
export interface InstanceAgePolicyGeo {
    /** ISO 3166-1 alpha-2 country code */
    readonly countryCode: string
    /** ISO 3166-2 subdivision code, or null for the entire country */
    readonly regionCode: string | null
    /** Policy action for the region, such as restrict or block */
    readonly action: string
}

/**
 * Regional age-policy configuration advertised in instance discovery
 *
 * @category Client and lifecycle
 */
export interface InstanceAgePolicy {
    /** Regions with an age policy */
    readonly geos: readonly InstanceAgePolicyGeo[]
}

/**
 * The selected server's service addresses, discovery metadata and matching URL helpers.
 * This frozen result is retained for one client, not refreshed on each later resolve.
 * Use assets and links to build URLs for this instance rather than the hosted default.
 * These helpers make no requests, inspect no credentials and do not refresh discovery or change caches.
 * Optional discovery sections added by newer Fluxer servers are preserved when present and omitted when an older
 * self-hosted instance does not advertise them
 *
 * @category Client and lifecycle
 */
export interface ResolvedInstance {
    /** Provider code-version indicator from discovery. It is not an API path version */
    readonly apiCodeVersion: number
    /** Server version string advertised by discovery, or null when omitted */
    readonly version: string | null
    /** Exact validated service bases from discovery */
    readonly endpoints: InstanceEndpoints
    /** Whether this instance advertises temporary upload URLs for attachment transfers */
    readonly presignedAttachmentUploads: boolean
    /** Whether this instance serves attachment downloads through its authenticated API endpoint instead of public media URLs.
     * False when discovery omits the flag, as Fluxer documents. A present value that is not a boolean makes the discovery document invalid.
     * The value is a snapshot from when the client resolved the instance, so an operator's later change appears only in a new client
     */
    readonly proxyAttachmentsThroughApi: boolean
    /** Whether this instance has community directory discovery switched on.
     * True when discovery omits the flag, as Fluxer documents. A present value that is not a boolean makes the discovery document invalid.
     * When false, the discovery namespace's search, apply, edit and withdraw operations fail with reason rejected, HTTP 400 and apiError.code discoveryDisabled (Fluxer code DISCOVERY_DISABLED), while fetchStatus and fetchCategories still answer.
     * The value is a snapshot from when the client resolved the instance, so an operator's later change appears only in a new client
     */
    readonly discoveryEnabled: boolean
    /** New discovery applications and listing edits are paused. Defaults to false */
    readonly discoveryApplicationsPaused: boolean
    /** Whether this instance has its soundboard on. When false or absent, every client.soundboard method fails with HTTP
     * 404, so check for true before offering soundboard commands. When true, the soundboard can still be off for some
     * communities, which soundboard on a guildCreate, guildSync or guildUpdate event tells.
     * Fluxer leaves the flag out while the soundboard is off, as older servers always do. An invalid value is omitted.
     * The value is a snapshot from when the client resolved the instance, so an operator's later change appears only in a new client
     */
    readonly soundboard?: boolean
    /** Whether voice channels on this instance can run on Fluxer's new voice system.
     * When true, client.voice.joinAndWait fails in such a channel with gatewayErrorCode VOICE_E2EE_REQUIRED unless it
     * passes fluxerVoice, while channels on the older system keep working. The flag does not say which channels are affected.
     * Fluxer leaves the flag out while the new system is off, as older servers always do. An invalid value is omitted.
     * The value is a snapshot from when the client resolved the instance, while instance.fetchExperiments reads the
     * current state as assignments.fluxerVoice
     */
    readonly fluxerVoice?: boolean
    /** Pure asset URL helpers bound to this instance's media and static-CDN bases.
     * They follow the assets namespace's input-field and fallback rules, return URLs directly and throw AssetUrlError for invalid input
     */
    readonly assets: AssetHelpers
    /** Pure application-link helpers bound to this instance's web application base.
     * They return URLs directly, throw HelperError for invalid input and perform no navigation or access check
     */
    readonly links: LinkHelpers
    /** The web domain migration that discovery announced, or null when the instance announced none.
     * Links and OAuth URLs always use the discovered web application base in endpoints, so they follow a migrated domain
     */
    readonly domainMigration: InstanceDomainMigration | null
    /** Instance limit rules advertised by discovery, or null when discovery omitted limits.
     * Deeply frozen when present. A malformed limits object makes the discovery document invalid
     */
    readonly limits: InstanceLimits | null
    /** Deployment codename advertised by discovery when present */
    readonly codename?: string
    /** Cache-busting version of the instance's custom community badge catalog when present */
    readonly customBadgesVersion?: string
    /** Custom community badges embedded inline in discovery when present */
    readonly guildBadges?: readonly InstanceDiscoveryGuildBadge[]
    /** Whether guildBadges contains only a subset and additional IDs should be fetched with instance.fetchBadges */
    readonly guildBadgesPartial?: boolean
    /** Custom artwork overrides for built-in community badges when advertised */
    readonly builtInGuildBadgeImages?: InstanceBuiltInGuildBadgeImages
    /** Built-in community badges hidden by this instance when advertised */
    readonly hiddenBuiltInGuildBadges?: readonly InstanceBuiltInGuildBadge[]
    /** Allowed voice server origins advertised by discovery when present */
    readonly voiceOrigins?: readonly string[]
    /** Active administrator notice banner, or null when none is active, omitted when absent */
    readonly notice?: InstanceNotice | null
    /** CAPTCHA configuration advertised by discovery when present */
    readonly captcha?: InstanceCaptcha
    /** GIF provider configuration advertised by discovery when present */
    readonly gif?: InstanceGif
    /** Single sign-on configuration advertised by discovery when present */
    readonly sso?: InstanceSso
    /** Public registration policy advertised by discovery when present */
    readonly registration?: InstanceRegistration
    /** Community topology and direct-message policy advertised by discovery when present */
    readonly community?: InstanceCommunity
    /** Optional third-party integrations advertised by discovery when present */
    readonly services?: InstanceServices
    /** Push notification settings advertised by discovery when present */
    readonly push?: InstancePush
    /** Public web application branding, setup and policy metadata when advertised */
    readonly appPublic?: InstanceAppPublic
    /** Regional age-policy configuration when advertised */
    readonly agePolicy?: InstanceAgePolicy
}

/**
 * Match criteria on an instance limit rule from discovery
 *
 * @category Client and lifecycle
 */
export interface InstanceLimitFilters {
    /** Account traits required for the rule to apply */
    readonly traits?: readonly string[]
    /** Community feature names required for the rule to apply */
    readonly guildFeatures?: readonly string[]
}

/**
 * One rule overriding default instance limits for matching accounts or communities
 *
 * @category Client and lifecycle
 */
export interface InstanceLimitRule {
    /** Rule identifier */
    readonly id: string
    /** Optional traits or community features required for this rule */
    readonly filters?: InstanceLimitFilters
    /** Numeric limit values keyed by Fluxer limit key name */
    readonly overrides: Readonly<Record<string, number>>
}

/**
 * Instance limit configuration advertised by discovery in `/.well-known/fluxer`
 *
 * @category Client and lifecycle
 */
export interface InstanceLimits {
    /** Schema version of the limits document */
    readonly version: number
    /** Trait names defined by this instance */
    readonly traitDefinitions: readonly string[]
    /** Ordered limit override rules */
    readonly rules: readonly InstanceLimitRule[]
    /** Hash of the instance's default limits */
    readonly defaultsHash: string
}

/** A web domain migration announced by instance discovery, such as hosted Fluxer moving its web app to a new domain.
 * A bot client records an enabled migration at Info when it first resolves the instance. Webhook and OAuth clients do not
 * log it. It changes no endpoint itself
 *
 * @category Client and lifecycle
 */
export interface InstanceDomainMigration {
    /** Whether the instance switched the migration on */
    readonly enabled: boolean
    /** Share of signed-out web visitors moved to the new domain, in basis points from 0 through 10,000, or null when not supplied */
    readonly anonymousRolloutBasisPoints: number | null
    /** Whether standalone app installs are forwarded to the new domain, or null when not supplied */
    readonly standaloneForwarding: boolean | null
    /** Passkey relying party ID for old origins, if advertised */
    readonly passkeyLegacyRpId?: string
}

/** Expected instance-resolution failures, including invalid options, connection trouble, deadline expiry, rate limits and client closure.
 * Default API calls add CancelledError, while native interruption remains in the Effect cause
 *
 * @category Errors
 */
export type InstanceResolveError =
    | import("./errors.js").ConnectionError
    | import("./errors.js").ConnectionTimeoutError
    | import("./errors.js").RateLimitError
    | import("./errors.js").ClientClosedError
    | import("./errors.js").ConfigurationError

/** Select community badges for client.instance.fetchBadges: Either up to 100 badge IDs, such as a Guild's badgeIds,
 * or one page of every community badge on the instance, with an optional catalog version tag. Unknown keys and invalid
 * values fail locally
 *
 * @category Client and lifecycle
 */
export type InstanceBadgeQuery = InstanceBadgeLookup | InstanceBadgePageQuery

/** Look up specific community badges by ID
 *
 * @category Client and lifecycle
 */
export interface InstanceBadgeLookup {
    /** 1 through 100 decimal badge IDs. Fluxer leaves out unknown and deleted IDs */
    readonly ids: readonly string[]
    /** Optional catalog version tag (1 through 64 characters) that allows Fluxer to serve a cached badge list */
    readonly version?: string
    /** Not accepted with ids. Look up specific IDs or page through every badge */
    readonly after?: never
    /** Not accepted with ids. Look up specific IDs or page through every badge */
    readonly limit?: never
}

/** Read one page of every community badge on the instance, in display order
 *
 * @category Client and lifecycle
 */
export interface InstanceBadgePageQuery {
    /** The nextAfter value of the previous page. Omit it for the first page */
    readonly after?: string
    /** Maximum badges in the page, an integer from 1 through 200, default 100 */
    readonly limit?: number
    /** Optional catalog version tag (1 through 64 characters) that allows Fluxer to serve a cached badge list */
    readonly version?: string
    /** Not accepted with pagination options. Look up specific IDs or page through every badge */
    readonly ids?: never
}

/** One custom badge that communities on the instance can show. The badge is frozen
 *
 * @category Client and lifecycle
 */
export interface InstanceBadge {
    /** Decimal badge ID, as listed in Guild.badgeIds */
    readonly id: string
    /** Badge name */
    readonly name: string
    /** Text shown under the name, null when the badge has none */
    readonly description: string | null
    /** URL of the badge image */
    readonly assetUrl: string
    /** URL the badge links to, null when it links nowhere */
    readonly href: string | null
    /** Display position as a decimal string. Badges are shown in ascending order of this value */
    readonly position: string
}

/** One frozen page of community badges from client.instance.fetchBadges
 *
 * @category Client and lifecycle
 */
export interface InstanceBadgePage {
    /** Version of the instance's badge list. It changes whenever a badge is created, edited, deleted or moved,
     * so badges kept under the same version are still current
     */
    readonly version: string
    /** The badges in display order */
    readonly badges: readonly InstanceBadge[]
    /** Pass as after to read the next page. Null on the last page and for a lookup by ids */
    readonly nextAfter: string | null
}

/**
 * Request options for client.instance.fetchExperiments, adding conditional ETag validation
 *
 * @category Options
 */
export interface ExperimentFetchOptions extends RequestOptions {
    /** Previously returned ETag header value, sent as If-None-Match so Fluxer may answer HTTP 304 when unchanged */
    readonly etag?: string
}

/**
 * Domain migration experiment assignment returned by GET /experiments
 *
 * @category Client and lifecycle
 */
export interface DomainMigrationExperimentAssignment {
    /** Whether the domain migration experiment is enabled for this caller */
    readonly enabled: boolean
}

/**
 * Channel threads experiment assignment returned by GET /experiments
 *
 * @category Client and lifecycle
 */
export interface ChannelThreadsExperimentAssignment {
    /** Always true when channel threads are active for this caller */
    readonly active: true
    /** Non-negative configuration version for the active thread rollout */
    readonly configVersion: number
}

/**
 * Plutonium page experiment assignment returned by GET /experiments
 *
 * @category Client and lifecycle
 */
export interface PlutoniumPageExperimentAssignment {
    /** Whether the plutonium page experiment is enabled for this caller */
    readonly enabled: boolean
}

/**
 * Peer-to-peer voice experiment assignment returned by GET /experiments
 *
 * @category Client and lifecycle
 */
export interface VoiceP2pExperimentAssignment {
    /** Whether peer-to-peer voice is enabled for this caller */
    readonly enabled: boolean
    /** Maximum peer-to-peer voice participants permitted for this caller */
    readonly maxParticipants: number
}

/**
 * Guild visits experiment assignment returned by GET /experiments
 *
 * @category Client and lifecycle
 */
export interface GuildVisitsExperimentAssignment {
    /** Whether guild visits are enabled for this caller */
    readonly enabled: boolean
}

/**
 * Experiment assignments returned by client.instance.fetchExperiments.
 * Known assignments are projected to typed camelCase properties while raw preserves the frozen wire map for forward
 * compatibility with newer server experiments
 *
 * @category Client and lifecycle
 */
export interface ExperimentAssignments {
    /** Domain migration assignment when active */
    readonly domainMigration?: DomainMigrationExperimentAssignment
    /** Channel threads assignment when active */
    readonly channelThreads?: ChannelThreadsExperimentAssignment
    /** Plutonium page assignment when active */
    readonly plutoniumPage?: PlutoniumPageExperimentAssignment
    /** Peer-to-peer voice assignment when active */
    readonly voiceP2p?: VoiceP2pExperimentAssignment
    /** Guild visits assignment when active */
    readonly guildVisits?: GuildVisitsExperimentAssignment
    /** Legacy favorites assignment. Current servers report both flags as true */
    readonly favorites?: {
        /** Account eligibility reported by the server */
        readonly enabled: boolean
        /** Instance availability reported by the server */
        readonly experimentEnabled: boolean
    }
    /** Legacy poll assignment. Current servers report both flags as true regardless of channel permissions */
    readonly polls?: {
        /** Account eligibility reported by the server */
        readonly enabled: boolean
        /** Instance availability reported by the server */
        readonly experimentEnabled: boolean
    }
    /** Self-assignable roles availability and experiment rollout when supplied */
    readonly selfAssignableRoles?: {
        /** Whether this account can use the feature */
        readonly enabled: boolean
        /** Whether the experiment is enabled */
        readonly experimentEnabled: boolean
    }
    /** Legacy assignment for the Fluxer app's sign-in token warning. The SDK does not filter outgoing bot messages based on it */
    readonly tokenSendWarning?: {
        /** Current servers report true for everyone. Older instances can report false or omit the assignment */
        readonly enabled: boolean
    }
    /** Assignment for Fluxer's new voice system. Fluxer leaves it out while the system is off, as older servers always do
     */
    readonly fluxerVoice?: {
        /** Whether voice channels on the instance can run on the new system. When true, client.voice.joinAndWait fails in
         * such a channel with gatewayErrorCode VOICE_E2EE_REQUIRED unless it passes fluxerVoice. The value is the same for
         * every account
         */
        readonly enabled: boolean
        /** Whether Fluxer turned the soundboard on for this account itself. When false, it can still be on in some of the
         * account's communities, which soundboard on their guildCreate event tells. Omitted on older servers
         */
        readonly soundboard?: boolean
    }
    /** Deeply frozen raw assignment object returned by Fluxer */
    readonly raw: Readonly<Record<string, unknown>>
}

/**
 * Conditional response from client.instance.fetchExperiments.
 * Narrow on modified to distinguish an unchanged HTTP 304 answer from a full HTTP 200 assignments payload
 *
 * @category Client and lifecycle
 */
export type ExperimentFetchResult =
    | {
          /** False when Fluxer answered HTTP 304 Not Modified for the supplied etag */
          readonly modified: false
          /** Response ETag header value, or null when absent */
          readonly etag: string | null
      }
    | {
          /** True when Fluxer answered HTTP 200 with experiment assignments */
          readonly modified: true
          /** Response ETag header value for subsequent conditional fetches, or null when absent */
          readonly etag: string | null
          /** Recommended polling interval in seconds */
          readonly pollIntervalSeconds: number
          /** Maximum poll jitter as a percentage from 0 through 50 */
          readonly pollJitterPercent: number
          /** Typed and raw experiment assignments returned by Fluxer */
          readonly assignments: ExperimentAssignments
      }
