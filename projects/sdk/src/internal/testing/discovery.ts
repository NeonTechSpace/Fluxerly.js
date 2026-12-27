/**
 * The hosted Fluxer instance discovery document and gateway information served by test transports.
 * Invariant: The document matches what hosted Fluxer publishes at its bootstrap URL, so a client under test resolves the
 * same API, gateway and media origins it uses in production without any network request.
 * Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */

/** The bootstrap URL a client with the default instance reads first */
export const hostedDiscoveryUrl = "https://fluxer.com/.well-known/fluxer"

/** The public document hosted Fluxer serves at the bootstrap URL */
export const hostedDiscoveryDocument = Object.freeze({
    api_code_version: 1,
    endpoints: Object.freeze({
        api_public: "https://fluxer.com/api",
        gateway: "wss://gateway.fluxer.com",
        media: "https://fluxerusercontent.com",
        static_cdn: "https://fluxerstatic.com",
        webapp: "https://fluxer.com",
        invite: "https://fluxer.gg",
    }),
    features: Object.freeze({ presigned_attachment_uploads: true }),
})

/** Guilds per recommended shard (GUILDS_PER_SHARD in fluxer_api/src/api/gateway/GatewayRequestService.ts:10 at 6aa78b49) */
const recommendedGuildsPerShard = 1_000

/** Fluxer's GET /gateway/bot answer for a bot in this many guilds, with the session start limit it sends every bot */
export function gatewayBotAnswer(guilds: number) {
    return {
        url: hostedDiscoveryDocument.endpoints.gateway,
        shards: Math.max(1, Math.ceil(guilds / recommendedGuildsPerShard)),
        session_start_limit: { total: 1_000, remaining: 999, reset_after: 14_400_000, max_concurrency: 1 },
    }
}
