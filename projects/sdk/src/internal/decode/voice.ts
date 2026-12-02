/**
 * Voice gateway decoders and command validators: VOICE_SERVER_UPDATE, VOICE_SIGNAL and opcode 4 VOICE_STATE_UPDATE.
 * Invariant: Inbound decoders accept the whole body or nothing and return frozen camelCase snapshots without touching
 * any cache. Outbound validators read each caller property once so validated values match what is sent on the wire.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { InputValidationFailure, inputValidationFailure, unsupportedKeyFailure } from "#sdk/input-validation"
import type { RtcRegion, VoiceIceServer, VoiceServerUpdate, VoiceSignal } from "#sdk/voice"
import { isValidTimeoutMs } from "../request-options.js"
import { count as nonNegativeInt32, identifier, inputGatewayId, record } from "./primitives.js"

/** Maximum nesting depth accepted inside an opaque VOICE_SIGNAL data object */
const maxSignalDataDepth = 64
/** Maximum container and leaf nodes cloned from one VOICE_SIGNAL data object */
const maxSignalDataNodes = 4_096
/** Maximum code points accepted for an outbound voice connection ID */
const maxConnectionIdLength = 64
/** Maximum Unicode code points accepted for a Fluxer voice connection ID in cache keys and lookups */
const maxVoiceCacheConnectionIdLength = 32
/** Default deadline in milliseconds for voice.joinAndWait */
const defaultVoiceJoinWaitTimeoutMs = 15_000

/** Outbound opcode 4 VOICE_STATE_UPDATE wire payload */
export interface GatewayVoiceStateUpdate {
    readonly guild_id: string
    readonly channel_id: string | null
    readonly connection_id?: string
    readonly self_mute: boolean
    readonly self_deaf: boolean
    readonly self_video?: boolean
    readonly self_stream?: boolean
}

const optionalNullableNonEmptyString = (value: unknown): value is string | null | undefined =>
    value === undefined || value === null || (typeof value === "string" && value.length > 0)

function decodeVoiceIceServer(value: unknown): VoiceIceServer | undefined {
    if (!record(value) || !Array.isArray(value.urls)) return undefined
    const urls: string[] = []
    for (const item of value.urls as readonly unknown[]) {
        if (typeof item !== "string" || item.length === 0) return undefined
        urls.push(item)
    }
    if (value.username !== undefined && typeof value.username !== "string") return undefined
    if (value.credential !== undefined && typeof value.credential !== "string") return undefined
    return Object.freeze({
        urls: Object.freeze(urls),
        ...(value.username === undefined ? {} : { username: value.username }),
        ...(value.credential === undefined ? {} : { credential: value.credential }),
    })
}

/** VOICE_SERVER_UPDATE: Decode a server-relayed or peer-to-peer voice connection grant into a frozen snapshot */
export function decodeVoiceServerUpdate(value: unknown): VoiceServerUpdate | undefined {
    if (
        !record(value) ||
        typeof value.connection_id !== "string" ||
        value.connection_id.length === 0 ||
        !identifier(value.channel_id) ||
        (value.guild_id !== undefined && value.guild_id !== null && !identifier(value.guild_id)) ||
        !optionalNullableNonEmptyString(value.endpoint) ||
        !optionalNullableNonEmptyString(value.token) ||
        (value.p2p !== undefined && typeof value.p2p !== "boolean") ||
        (value.ice_servers !== undefined && !Array.isArray(value.ice_servers)) ||
        !optionalNullableNonEmptyString(value.e2ee_key) ||
        !optionalNullableNonEmptyString(value.room) ||
        (value.shard !== undefined && value.shard !== null && !nonNegativeInt32(value.shard))
    )
        return undefined
    const iceServers: VoiceIceServer[] = []
    if (Array.isArray(value.ice_servers)) {
        for (const item of value.ice_servers as readonly unknown[]) {
            const server = decodeVoiceIceServer(item)
            if (!server) return undefined
            iceServers.push(server)
        }
    }
    return Object.freeze({
        connectionId: value.connection_id,
        channelId: value.channel_id,
        guildId: typeof value.guild_id === "string" ? value.guild_id : null,
        endpoint: typeof value.endpoint === "string" ? value.endpoint : null,
        token: typeof value.token === "string" ? value.token : null,
        p2p: value.p2p === true,
        iceServers: Object.freeze(iceServers),
        e2eeKey: typeof value.e2ee_key === "string" ? value.e2ee_key : null,
        room: typeof value.room === "string" ? value.room : null,
        shard: typeof value.shard === "number" ? value.shard : null,
    })
}

/**
 * Iteratively deep-clone and freeze a JSON object relayed in VOICE_SIGNAL.data without risking stack overflow or
 * prototype mutation on keys such as __proto__
 */
function cloneSignalData(root: Record<string, unknown>): Readonly<Record<string, unknown>> | undefined {
    const out: Record<string, unknown> = {}
    const containers: object[] = [out]
    const seen = new Set<object>([root])
    type Frame =
        | {
              readonly kind: "object"
              readonly source: Record<string, unknown>
              readonly target: Record<string, unknown>
              readonly depth: number
          }
        | {
              readonly kind: "array"
              readonly source: readonly unknown[]
              readonly target: unknown[]
              readonly depth: number
          }
    const stack: Frame[] = [{ kind: "object", source: root, target: out, depth: 0 }]
    let nodes = 1

    const convert = (item: unknown, depth: number): { readonly ok: true; readonly value: unknown } | undefined => {
        nodes += 1
        if (nodes > maxSignalDataNodes) return undefined
        if (item === null || typeof item === "string" || typeof item === "boolean") return { ok: true, value: item }
        if (typeof item === "number") return Number.isFinite(item) ? { ok: true, value: item } : undefined
        if (typeof item !== "object") return undefined
        if (depth >= maxSignalDataDepth || seen.has(item)) return undefined
        seen.add(item)
        if (Array.isArray(item)) {
            const copy: unknown[] = []
            containers.push(copy)
            stack.push({ kind: "array", source: item, target: copy, depth: depth + 1 })
            return { ok: true, value: copy }
        }
        const copy: Record<string, unknown> = {}
        containers.push(copy)
        stack.push({ kind: "object", source: item as Record<string, unknown>, target: copy, depth: depth + 1 })
        return { ok: true, value: copy }
    }

    while (stack.length > 0) {
        const frame = stack.pop()!
        if (frame.kind === "array") {
            for (const item of frame.source) {
                const cloned = convert(item, frame.depth)
                if (!cloned) return undefined
                frame.target.push(cloned.value)
            }
        } else {
            for (const key of Object.keys(frame.source)) {
                const cloned = convert(frame.source[key], frame.depth)
                if (!cloned) return undefined
                Object.defineProperty(frame.target, key, {
                    value: cloned.value,
                    enumerable: true,
                    writable: false,
                    configurable: false,
                })
            }
        }
    }
    for (const container of containers) Object.freeze(container)
    return out
}

/** VOICE_SIGNAL: Decode a peer-to-peer voice signaling dispatch into a frozen snapshot */
export function decodeVoiceSignal(value: unknown): VoiceSignal | undefined {
    if (
        !record(value) ||
        (value.guild_id !== undefined && value.guild_id !== null && !identifier(value.guild_id)) ||
        !identifier(value.channel_id) ||
        typeof value.from !== "string" ||
        value.from.length === 0 ||
        !identifier(value.user_id) ||
        !record(value.data)
    )
        return undefined
    const data = cloneSignalData(value.data)
    if (!data) return undefined
    return Object.freeze({
        guildId: typeof value.guild_id === "string" ? value.guild_id : null,
        channelId: value.channel_id,
        from: value.from,
        userId: value.user_id,
        data,
    })
}

function validateGatewayGuildId(value: unknown): string | InputValidationFailure {
    if (typeof value !== "string")
        return inputValidationFailure(
            "guildId",
            "type",
            "Guild IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    const id = inputGatewayId(value)
    return id !== undefined
        ? id
        : inputValidationFailure(
              "guildId",
              "format",
              "Guild IDs must be positive canonical decimal strings no greater than 9223372036854775807, because JavaScript numbers cannot hold Fluxer IDs exactly",
          )
}

function validateGatewayChannelId(value: unknown, nullable: boolean): string | null | InputValidationFailure {
    if (nullable && value === null) return null
    if (typeof value !== "string")
        return inputValidationFailure(
            "channelId",
            "type",
            nullable
                ? "Channel ID must be a decimal string, or null to disconnect"
                : "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    const id = inputGatewayId(value)
    return id !== undefined
        ? id
        : inputValidationFailure(
              "channelId",
              "format",
              "Channel IDs must be positive canonical decimal strings no greater than 9223372036854775807, because JavaScript numbers cannot hold Fluxer IDs exactly",
          )
}

function validateOptionalBoolean(
    value: unknown,
    path: "selfMute" | "selfDeaf" | "selfVideo" | "selfStream",
): boolean | undefined | InputValidationFailure {
    if (value === undefined) return undefined
    if (typeof value !== "boolean") return inputValidationFailure(path, "type", `The ${path} flag must be a boolean`)
    return value
}

function validateOptionalConnectionId(value: unknown): string | undefined | InputValidationFailure {
    if (value === undefined) return undefined
    if (typeof value !== "string")
        return inputValidationFailure("connectionId", "type", "Voice connection IDs must be strings")
    if (value.trim().length === 0 || !value.isWellFormed())
        return inputValidationFailure(
            "connectionId",
            "format",
            "Voice connection IDs must be non-empty well-formed Unicode strings",
        )
    // oxlint-disable-next-line typescript/no-misused-spread -- the length limit counts Unicode code points
    if ([...value].length > maxConnectionIdLength)
        return inputValidationFailure(
            "connectionId",
            "length",
            `Voice connection IDs must contain at most ${maxConnectionIdLength} Unicode code points`,
        )
    return value
}

const joinKeys = ["guildId", "channelId", "selfMute", "selfDeaf", "selfVideo", "selfStream"] as const
const updateKeys = ["guildId", "channelId", "connectionId", "selfMute", "selfDeaf", "selfVideo", "selfStream"] as const

/** Validate and freeze a voice.join input, reading each property at most once */
export function validateVoiceJoin(value: unknown): GatewayVoiceStateUpdate | InputValidationFailure {
    if (!record(value)) return inputValidationFailure("input", "type", "Voice join input must be an object")
    const unsupported = unsupportedKeyFailure(value, joinKeys, "input", "the voice join input")
    if (unsupported) return unsupported
    const guildId = validateGatewayGuildId(value.guildId)
    if (guildId instanceof InputValidationFailure) return guildId
    const channelId = validateGatewayChannelId(value.channelId, false)
    if (channelId instanceof InputValidationFailure) return channelId
    const selfMute = validateOptionalBoolean(value.selfMute, "selfMute")
    if (selfMute instanceof InputValidationFailure) return selfMute
    const selfDeaf = validateOptionalBoolean(value.selfDeaf, "selfDeaf")
    if (selfDeaf instanceof InputValidationFailure) return selfDeaf
    const selfVideo = validateOptionalBoolean(value.selfVideo, "selfVideo")
    if (selfVideo instanceof InputValidationFailure) return selfVideo
    const selfStream = validateOptionalBoolean(value.selfStream, "selfStream")
    if (selfStream instanceof InputValidationFailure) return selfStream
    return Object.freeze({
        guild_id: guildId,
        channel_id: channelId,
        self_mute: selfMute ?? false,
        self_deaf: selfDeaf ?? false,
        ...(selfVideo === undefined ? {} : { self_video: selfVideo }),
        ...(selfStream === undefined ? {} : { self_stream: selfStream }),
    })
}

/** Validate and freeze a voice.leave community ID */
export function validateVoiceLeave(guildId: unknown): GatewayVoiceStateUpdate | InputValidationFailure {
    const validated = validateGatewayGuildId(guildId)
    if (validated instanceof InputValidationFailure) return validated
    return Object.freeze({
        guild_id: validated,
        channel_id: null,
        self_mute: false,
        self_deaf: false,
    })
}

/** Validate and freeze a voice.updateState input, reading each property at most once */
export function validateVoiceStateUpdate(value: unknown): GatewayVoiceStateUpdate | InputValidationFailure {
    if (!record(value)) return inputValidationFailure("input", "type", "Voice state update input must be an object")
    const unsupported = unsupportedKeyFailure(value, updateKeys, "input", "the voice state update input")
    if (unsupported) return unsupported
    const guildId = validateGatewayGuildId(value.guildId)
    if (guildId instanceof InputValidationFailure) return guildId
    const channelId = validateGatewayChannelId(value.channelId, true)
    if (channelId instanceof InputValidationFailure) return channelId
    const connectionId = validateOptionalConnectionId(value.connectionId)
    if (connectionId instanceof InputValidationFailure) return connectionId
    const selfMute = validateOptionalBoolean(value.selfMute, "selfMute")
    if (selfMute instanceof InputValidationFailure) return selfMute
    const selfDeaf = validateOptionalBoolean(value.selfDeaf, "selfDeaf")
    if (selfDeaf instanceof InputValidationFailure) return selfDeaf
    const selfVideo = validateOptionalBoolean(value.selfVideo, "selfVideo")
    if (selfVideo instanceof InputValidationFailure) return selfVideo
    const selfStream = validateOptionalBoolean(value.selfStream, "selfStream")
    if (selfStream instanceof InputValidationFailure) return selfStream
    return Object.freeze({
        guild_id: guildId,
        channel_id: channelId,
        ...(connectionId === undefined ? {} : { connection_id: connectionId }),
        self_mute: selfMute ?? false,
        self_deaf: selfDeaf ?? false,
        ...(selfVideo === undefined ? {} : { self_video: selfVideo }),
        ...(selfStream === undefined ? {} : { self_stream: selfStream }),
    })
}

/** Validate default-API options passed to client.voice commands */
export function validateVoiceOptions(options: unknown): InputValidationFailure | undefined {
    if (options === undefined) return undefined
    if (!record(options)) return inputValidationFailure("options", "type", "Voice command options must be an object")
    return unsupportedKeyFailure(options, ["signal"], "options", "the voice command options")
}

/** Validate options passed to client.voice.joinAndWait, reading each property once */
export function validateVoiceJoinWaitOptions(
    options: unknown,
    allowSignal = false,
): { readonly timeoutMs: number } | InputValidationFailure {
    if (options === undefined) return { timeoutMs: defaultVoiceJoinWaitTimeoutMs }
    if (!record(options)) return inputValidationFailure("options", "type", "Voice join wait options must be an object")
    const allowed = allowSignal ? ["timeoutMs", "signal"] : ["timeoutMs"]
    const unsupported = unsupportedKeyFailure(options, allowed, "options", "the voice join wait options")
    if (unsupported) return unsupported
    const timeoutMs = options.timeoutMs
    if (timeoutMs !== undefined && !isValidTimeoutMs(timeoutMs))
        return inputValidationFailure(
            "timeoutMs",
            "range",
            "The option timeoutMs must be an integer from 1 through 2,147,483,647 milliseconds",
        )
    return { timeoutMs: timeoutMs ?? defaultVoiceJoinWaitTimeoutMs }
}

/** Whether a string is a valid Fluxer voice connection ID (1 through 32 well-formed Unicode code points) */
export function isValidVoiceCacheConnectionId(value: unknown): value is string {
    if (typeof value !== "string" || value.length === 0 || !value.isWellFormed()) return false
    // oxlint-disable-next-line typescript/no-misused-spread -- the length limit counts Unicode code points
    const length = [...value].length
    return length >= 1 && length <= maxVoiceCacheConnectionIdLength
}

/** Validate a required voice connection ID for cache lookups */
export function validateVoiceCacheConnectionId(value: unknown): string | InputValidationFailure {
    if (typeof value !== "string")
        return inputValidationFailure("connectionId", "type", "Voice connection IDs must be strings")
    if (!isValidVoiceCacheConnectionId(value))
        return inputValidationFailure(
            "connectionId",
            "format",
            `Voice connection IDs must contain 1 through ${maxVoiceCacheConnectionIdLength} well-formed Unicode code points`,
        )
    return value
}

/** Decode READY.rtc_regions into a frozen list of voice regions, or undefined when malformed */
export function decodeRtcRegions(value: unknown): readonly RtcRegion[] | undefined {
    if (!Array.isArray(value)) return undefined
    const regions: RtcRegion[] = []
    for (const item of value as readonly unknown[]) {
        if (
            !record(item) ||
            typeof item.id !== "string" ||
            item.id.length === 0 ||
            typeof item.name !== "string" ||
            item.name.length === 0 ||
            typeof item.emoji !== "string"
        )
            return undefined
        regions.push(Object.freeze({ id: item.id, name: item.name, emoji: item.emoji }))
    }
    return Object.freeze(regions)
}
