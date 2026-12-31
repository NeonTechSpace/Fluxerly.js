/**
 * Instance experiment reads: Conditional ETag request validation and response decoding for client.instance.fetchExperiments.
 * Invariant: Requests go through the shared REST scheduler as guild-family reads, send If-None-Match when an ETag is
 * supplied, accept HTTP 200 and HTTP 304 without caching, and freeze both typed assignments and the raw wire map.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type {
    ChannelThreadsExperimentAssignment,
    ExperimentAssignments,
    ExperimentFetchOptions,
    ExperimentFetchResult,
    VoiceP2pExperimentAssignment,
} from "#sdk/instance"
import { InputValidationFailure, inputValidationFailure } from "#sdk/input-validation"
import { integerInRange, record } from "./decode/primitives.js"
import type { GuildRequest } from "./guilds.js"

const maxEtagLength = 512

const validEtag = (value: unknown): value is string =>
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxEtagLength &&
    value.isWellFormed() &&
    // oxlint-disable-next-line no-control-regex -- rejects control characters and header-breaking CR/LF in ETag values
    !/[\x00-\x1f\x7f]/u.test(value)

function deepFreezeValue(value: unknown, depth = 0): unknown {
    if (depth >= 8 || value === null || typeof value !== "object") return value
    if (Array.isArray(value)) {
        return Object.freeze(value.map((item) => deepFreezeValue(item, depth + 1)))
    }
    const copy: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        Object.defineProperty(copy, key, {
            value: deepFreezeValue(item, depth + 1),
            enumerable: true,
            writable: false,
            configurable: false,
        })
    }
    return Object.freeze(copy)
}

function decodeToggle(value: unknown) {
    if (!record(value) || typeof value.enabled !== "boolean") return undefined
    return Object.freeze({ enabled: value.enabled })
}

function decodeChannelThreads(value: unknown): ChannelThreadsExperimentAssignment | undefined {
    if (!record(value) || value.active !== true || !integerInRange(value.config_version, 0, Number.MAX_SAFE_INTEGER))
        return undefined
    return Object.freeze({ active: true, configVersion: value.config_version })
}

function decodeVoiceP2p(value: unknown): VoiceP2pExperimentAssignment | undefined {
    if (
        !record(value) ||
        typeof value.enabled !== "boolean" ||
        !integerInRange(value.max_participants, 1, Number.MAX_SAFE_INTEGER)
    )
        return undefined
    return Object.freeze({ enabled: value.enabled, maxParticipants: value.max_participants })
}

function decodeFeature(value: unknown) {
    if (!record(value) || typeof value.enabled !== "boolean" || typeof value.experiment_enabled !== "boolean")
        return undefined
    return Object.freeze({ enabled: value.enabled, experimentEnabled: value.experiment_enabled })
}

function decodeFluxerVoice(value: unknown) {
    if (!record(value) || typeof value.enabled !== "boolean") return undefined
    if (value.soundboard !== undefined && typeof value.soundboard !== "boolean") return undefined
    return Object.freeze({
        enabled: value.enabled,
        ...(value.soundboard === undefined ? {} : { soundboard: value.soundboard }),
    })
}

function decodeAssignments(value: unknown): ExperimentAssignments | undefined {
    if (!record(value)) return undefined
    const domainMigration = decodeToggle(value.domain_migration)
    if (value.domain_migration !== undefined && !domainMigration) return undefined
    const channelThreads = value.channel_threads === undefined ? undefined : decodeChannelThreads(value.channel_threads)
    if (value.channel_threads !== undefined && channelThreads === undefined) return undefined
    const plutoniumPage = decodeToggle(value.plutonium_page)
    if (value.plutonium_page !== undefined && !plutoniumPage) return undefined
    const voiceP2p = value.voice_p2p === undefined ? undefined : decodeVoiceP2p(value.voice_p2p)
    if (value.voice_p2p !== undefined && voiceP2p === undefined) return undefined
    const guildVisits = decodeToggle(value.guild_visits)
    if (value.guild_visits !== undefined && !guildVisits) return undefined
    // Fluxer's experiments guide omits this field. ExperimentController still sends it with enabled set to true
    const tokenSendWarning = decodeToggle(value.token_send_warning)
    if (value.token_send_warning !== undefined && !tokenSendWarning) return undefined
    const fluxerVoice = decodeFluxerVoice(value.fluxer_voice)
    if (value.fluxer_voice !== undefined && !fluxerVoice) return undefined
    const favorites = decodeFeature(value.favorites)
    if (value.favorites !== undefined && !favorites) return undefined
    const polls = decodeFeature(value.polls)
    if (value.polls !== undefined && !polls) return undefined
    const selfAssignableRoles = decodeFeature(value.self_assignable_roles)
    if (value.self_assignable_roles !== undefined && !selfAssignableRoles) return undefined
    return Object.freeze({
        ...(domainMigration ? { domainMigration } : {}),
        ...(channelThreads === undefined ? {} : { channelThreads }),
        ...(plutoniumPage ? { plutoniumPage } : {}),
        ...(voiceP2p === undefined ? {} : { voiceP2p }),
        ...(guildVisits ? { guildVisits } : {}),
        ...(tokenSendWarning ? { tokenSendWarning } : {}),
        ...(fluxerVoice ? { fluxerVoice } : {}),
        ...(favorites ? { favorites } : {}),
        ...(polls ? { polls } : {}),
        ...(selfAssignableRoles ? { selfAssignableRoles } : {}),
        raw: deepFreezeValue(value) as Readonly<Record<string, unknown>>,
    })
}

/** Build one GET /experiments request with optional If-None-Match conditional validation */
export function instanceExperiments(
    options?: ExperimentFetchOptions,
): GuildRequest<ExperimentFetchResult> | InputValidationFailure {
    let etag: string | undefined
    if (options !== undefined) {
        if (!record(options))
            return inputValidationFailure("options", "type", "Experiment fetch options must be an object")
        const rawEtag = options.etag
        if (rawEtag !== undefined) {
            if (!validEtag(rawEtag))
                return inputValidationFailure(
                    "options.etag",
                    "format",
                    "The etag option must be a non-empty string of at most 512 characters without control characters",
                )
            etag = rawEtag
        }
    }
    return {
        guildId: "instance",
        bucket: "instance:experiments",
        path: "/experiments",
        method: "GET",
        status: 200,
        allowNotModified: true,
        ...(etag === undefined ? {} : { ifNoneMatch: etag }),
        onNotModified: (response) =>
            Object.freeze({
                modified: false as const,
                etag: response.headers.get("etag") ?? null,
            }),
        decode: (value, _instance, response) => {
            if (
                !record(value) ||
                typeof value.poll_interval_seconds !== "number" ||
                !Number.isSafeInteger(value.poll_interval_seconds) ||
                !integerInRange(value.poll_jitter_percent, 0, 50)
            )
                return undefined
            const assignments = decodeAssignments(value.assignments)
            if (assignments === undefined) return undefined
            return Object.freeze({
                modified: true as const,
                etag: response?.headers.get("etag") ?? null,
                pollIntervalSeconds: value.poll_interval_seconds,
                pollJitterPercent: value.poll_jitter_percent,
                assignments,
            })
        },
    }
}
