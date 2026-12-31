/**
 * Voice gateway decoders and command validators: VOICE_SERVER_UPDATE, VOICE_SIGNAL and opcode 4 VOICE_STATE_UPDATE.
 * Invariant: Inbound decoders accept the whole body or nothing and return frozen camelCase snapshots without touching
 * any cache. Outbound validators read each caller property once so validated values match what is sent on the wire.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { InputValidationFailure, inputValidationFailure, unsupportedKeyFailure } from "#sdk/input-validation"
import type { RtcRegion, VoiceIceServer, VoiceServerUpdate, VoiceSignal } from "#sdk/voice"
import { maxClientPayloadBytes, Opcode } from "../protocol/gateway.js"
import { isValidTimeoutMs } from "../request-options.js"
import {
    count as nonNegativeInt32,
    gatewayIdentifier,
    identifier,
    inputGatewayId,
    inputId,
    record,
} from "./primitives.js"

/** Maximum nesting depth accepted inside an opaque VOICE_SIGNAL data object */
const maxSignalDataDepth = 64
/** Maximum container and leaf nodes cloned from one VOICE_SIGNAL data object */
const maxSignalDataNodes = 4_096
/** Maximum code points accepted for an outbound voice connection ID */
const maxConnectionIdLength = 64
/** Maximum Unicode code points accepted for a Fluxer voice connection ID in cache keys and lookups */
const maxVoiceCacheConnectionIdLength = 32
/** Maximum number of stream keys allowed in opcode 4 viewer_stream_keys */
const maxViewerStreamKeys = 256
/** Maximum character length allowed for a numeric coordinate string */
const maxCoordinateStringLength = 32
/** Canonical decimal pattern accepted for numeric coordinate strings */
const numericCoordinatePattern = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/
/** Default deadline in milliseconds for voice.joinAndWait */
const defaultVoiceJoinWaitTimeoutMs = 15_000

/** Outbound opcode 4 VOICE_STATE_UPDATE wire payload */
export interface GatewayVoiceStateUpdate {
    readonly guild_id: string | null
    readonly channel_id: string | null
    readonly connection_id?: string
    readonly self_mute: boolean
    readonly self_deaf: boolean
    readonly self_video?: boolean
    readonly self_stream?: boolean
    readonly is_mobile?: boolean
    readonly viewer_stream_keys?: readonly string[] | null
    readonly latitude?: number | string
    readonly longitude?: number | string
    readonly p2p?: boolean
    readonly fluxer_voice?: boolean
}

/** The token of a grant whose voice server is gone is empty (lost_server_update in
 * fluxer_gateway/src/fluxer_gateway/voice/engine.gleam:429-443 at 9309afd1)
 */
const isLostServer = (value: Record<string, unknown>): boolean => value.fluxer_voice === true && value.endpoint === null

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

/** VOICE_SERVER_UPDATE: Decode a server-relayed or peer-to-peer voice connection grant, or the notice that a connection's
 * server on Fluxer's new voice system is gone, into a frozen snapshot
 */
export function decodeVoiceServerUpdate(value: unknown): VoiceServerUpdate | undefined {
    if (
        !record(value) ||
        typeof value.connection_id !== "string" ||
        value.connection_id.length === 0 ||
        !identifier(value.channel_id) ||
        (value.guild_id !== undefined && value.guild_id !== null && !identifier(value.guild_id)) ||
        !optionalNullableNonEmptyString(value.endpoint) ||
        !(optionalNullableNonEmptyString(value.token) || (value.token === "" && isLostServer(value))) ||
        (value.p2p !== undefined && typeof value.p2p !== "boolean") ||
        (value.fluxer_voice !== undefined && typeof value.fluxer_voice !== "boolean") ||
        !optionalNullableNonEmptyString(value.region_id) ||
        (value.media_transport !== undefined && value.media_transport !== null && !record(value.media_transport)) ||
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
    const mediaTransport = record(value.media_transport) ? cloneSignalData(value.media_transport) : null
    if (mediaTransport === undefined) return undefined
    return Object.freeze({
        connectionId: value.connection_id,
        channelId: value.channel_id,
        guildId: typeof value.guild_id === "string" ? value.guild_id : null,
        endpoint: typeof value.endpoint === "string" ? value.endpoint : null,
        token: typeof value.token === "string" && value.token.length > 0 ? value.token : null,
        p2p: value.p2p === true,
        fluxerVoice: value.fluxer_voice === true,
        iceServers: Object.freeze(iceServers),
        e2eeKey: typeof value.e2ee_key === "string" ? value.e2ee_key : null,
        room: typeof value.room === "string" ? value.room : null,
        shard: typeof value.shard === "number" ? value.shard : null,
        regionId: typeof value.region_id === "string" ? value.region_id : null,
        mediaTransport,
    })
}

/**
 * Iteratively deep-clone and freeze a JSON object relayed in VOICE_SIGNAL.data or a grant's media_transport without risking stack overflow or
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

function validateGatewayGuildId(value: unknown, nullable = false): string | null | InputValidationFailure {
    if (nullable && value === null) return null
    if (typeof value !== "string")
        return inputValidationFailure(
            "guildId",
            "type",
            nullable
                ? "Guild IDs must be decimal strings, or null for a private call"
                : "Guild IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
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
    path: "selfMute" | "selfDeaf" | "selfVideo" | "selfStream" | "isMobile" | "p2p" | "fluxerVoice",
): boolean | undefined | InputValidationFailure {
    if (value === undefined) return undefined
    if (typeof value !== "boolean") return inputValidationFailure(path, "type", `The ${path} flag must be a boolean`)
    return value
}

function validateRequiredConnectionId(value: unknown): string | InputValidationFailure {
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

function validateOptionalConnectionId(value: unknown): string | undefined | InputValidationFailure {
    if (value === undefined) return undefined
    return validateRequiredConnectionId(value)
}

function validateSingleCoordinate(
    value: unknown,
    path: string,
    label: "Latitude" | "Longitude",
    minimum: number,
    maximum: number,
): number | string | InputValidationFailure {
    if (typeof value === "number") {
        if (!Number.isFinite(value) || value < minimum || value > maximum)
            return inputValidationFailure(
                path,
                "range",
                `${label} must be a finite number from ${minimum} through ${maximum}`,
            )
        return value
    }
    if (typeof value === "string") {
        if (value.length === 0)
            return inputValidationFailure(path, "format", `${label} strings must be non-empty numeric strings`)
        if (value.length > maxCoordinateStringLength)
            return inputValidationFailure(
                path,
                "length",
                `${label} strings must contain at most ${maxCoordinateStringLength} characters`,
            )
        if (!numericCoordinatePattern.test(value))
            return inputValidationFailure(
                path,
                "format",
                `${label} strings must be valid decimal numbers without whitespace`,
            )
        const parsed = Number(value)
        if (!Number.isFinite(parsed) || parsed < minimum || parsed > maximum)
            return inputValidationFailure(path, "range", `${label} must be from ${minimum} through ${maximum}`)
        return value
    }
    return inputValidationFailure(path, "type", `${label} must be a finite number or numeric string`)
}

/** Validate an optional paired latitude/longitude coordinate pair for opcode 4 or Identify d.properties */
export function validateCoordinates(
    rawLatitude: unknown,
    rawLongitude: unknown,
    prefix = "",
): { readonly latitude?: number | string; readonly longitude?: number | string } | InputValidationFailure {
    if (rawLatitude === undefined && rawLongitude === undefined) return {}
    const latitudePath = prefix ? `${prefix}.latitude` : "latitude"
    const longitudePath = prefix ? `${prefix}.longitude` : "longitude"
    if (rawLatitude === undefined || rawLongitude === undefined)
        return inputValidationFailure(
            rawLatitude === undefined ? latitudePath : longitudePath,
            "relationship",
            "Latitude and longitude must be supplied together",
        )
    const latitude = validateSingleCoordinate(rawLatitude, latitudePath, "Latitude", -90, 90)
    if (latitude instanceof InputValidationFailure) return latitude
    const longitude = validateSingleCoordinate(rawLongitude, longitudePath, "Longitude", -180, 180)
    if (longitude instanceof InputValidationFailure) return longitude
    return { latitude, longitude }
}

function isValidStreamKey(value: unknown): value is string {
    if (typeof value !== "string") return false
    const parts = value.split(":")
    if (parts.length !== 3) return false
    const [scope, channelId, connectionId] = parts as [string, string, string]
    if (scope !== "dm" && !gatewayIdentifier(scope)) return false
    if (!gatewayIdentifier(channelId)) return false
    return connectionId.trim().length > 0 && isValidVoiceCacheConnectionId(connectionId)
}

function validateViewerStreamKeys(value: unknown): readonly string[] | null | undefined | InputValidationFailure {
    if (value === undefined) return undefined
    if (value === null) return null
    if (!Array.isArray(value))
        return inputValidationFailure(
            "viewerStreamKeys",
            "type",
            "The viewerStreamKeys field must be an array of stream keys or null",
        )
    if (value.length > maxViewerStreamKeys)
        return inputValidationFailure(
            "viewerStreamKeys",
            "length",
            `The viewerStreamKeys field can contain at most ${maxViewerStreamKeys} stream keys`,
        )
    const snapshot = Array.from(value as readonly unknown[])
    const keys: string[] = []
    for (let index = 0; index < snapshot.length; index += 1) {
        const key = snapshot[index]
        if (!isValidStreamKey(key))
            return inputValidationFailure(
                `viewerStreamKeys[${index}]`,
                "format",
                "Each stream key must be formatted as guildId:channelId:connectionId or dm:channelId:connectionId",
            )
        keys.push(key)
    }
    return Object.freeze(keys)
}

const joinKeys = [
    "guildId",
    "channelId",
    "selfMute",
    "selfDeaf",
    "selfVideo",
    "selfStream",
    "isMobile",
    "viewerStreamKeys",
    "latitude",
    "longitude",
    "p2p",
    "fluxerVoice",
] as const
const updateKeys = [
    "guildId",
    "channelId",
    "connectionId",
    "selfMute",
    "selfDeaf",
    "selfVideo",
    "selfStream",
    "isMobile",
    "viewerStreamKeys",
    "latitude",
    "longitude",
    "p2p",
    "fluxerVoice",
] as const

function checkVoicePayloadSize(payload: GatewayVoiceStateUpdate): InputValidationFailure | undefined {
    if (Buffer.byteLength(JSON.stringify({ op: Opcode.voiceStateUpdate, d: payload })) > maxClientPayloadBytes)
        return inputValidationFailure(
            "viewerStreamKeys",
            "length",
            `The encoded voice state update must be at most ${maxClientPayloadBytes.toLocaleString("en-US")} bytes`,
        )
    return undefined
}

/** Validate and freeze a voice.join input, reading each property at most once */
export function validateVoiceJoin(value: unknown): GatewayVoiceStateUpdate | InputValidationFailure {
    if (!record(value)) return inputValidationFailure("input", "type", "Voice join input must be an object")
    const unsupported = unsupportedKeyFailure(value, joinKeys, "input", "the voice join input")
    if (unsupported) return unsupported
    const guildId = validateGatewayGuildId(value.guildId, true)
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
    const isMobile = validateOptionalBoolean(value.isMobile, "isMobile")
    if (isMobile instanceof InputValidationFailure) return isMobile
    const viewerStreamKeys = validateViewerStreamKeys(value.viewerStreamKeys)
    if (viewerStreamKeys instanceof InputValidationFailure) return viewerStreamKeys
    const coordinates = validateCoordinates(value.latitude, value.longitude)
    if (coordinates instanceof InputValidationFailure) return coordinates
    const p2p = validateOptionalBoolean(value.p2p, "p2p")
    if (p2p instanceof InputValidationFailure) return p2p
    const fluxerVoice = validateOptionalBoolean(value.fluxerVoice, "fluxerVoice")
    if (fluxerVoice instanceof InputValidationFailure) return fluxerVoice
    const payload: GatewayVoiceStateUpdate = Object.freeze({
        guild_id: guildId,
        channel_id: channelId,
        self_mute: selfMute ?? false,
        self_deaf: selfDeaf ?? false,
        ...(selfVideo === undefined ? {} : { self_video: selfVideo }),
        ...(selfStream === undefined ? {} : { self_stream: selfStream }),
        ...(isMobile === undefined ? {} : { is_mobile: isMobile }),
        ...(viewerStreamKeys === undefined ? {} : { viewer_stream_keys: viewerStreamKeys }),
        ...(coordinates.latitude === undefined
            ? {}
            : { latitude: coordinates.latitude, longitude: coordinates.longitude }),
        ...(p2p === undefined ? {} : { p2p }),
        ...(fluxerVoice === undefined ? {} : { fluxer_voice: fluxerVoice }),
    })
    return checkVoicePayloadSize(payload) ?? payload
}

/** Validate and freeze a voice.leave community ID */
export function validateVoiceLeave(guildId: unknown): GatewayVoiceStateUpdate | InputValidationFailure {
    const validated = validateGatewayGuildId(guildId, false)
    if (validated instanceof InputValidationFailure) return validated
    return Object.freeze({
        guild_id: validated,
        channel_id: null,
        self_mute: false,
        self_deaf: false,
    })
}

/** Validate and freeze a voice.leaveCall private-call disconnect payload */
export function validateVoiceLeaveCall(connectionId: unknown): GatewayVoiceStateUpdate | InputValidationFailure {
    const validated = validateRequiredConnectionId(connectionId)
    if (validated instanceof InputValidationFailure) return validated
    return Object.freeze({
        guild_id: null,
        channel_id: null,
        connection_id: validated,
        self_mute: false,
        self_deaf: false,
    })
}

/** Validate and freeze a voice.updateState input, reading each property at most once */
export function validateVoiceStateUpdate(value: unknown): GatewayVoiceStateUpdate | InputValidationFailure {
    if (!record(value)) return inputValidationFailure("input", "type", "Voice state update input must be an object")
    const unsupported = unsupportedKeyFailure(value, updateKeys, "input", "the voice state update input")
    if (unsupported) return unsupported
    const guildId = validateGatewayGuildId(value.guildId, true)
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
    const isMobile = validateOptionalBoolean(value.isMobile, "isMobile")
    if (isMobile instanceof InputValidationFailure) return isMobile
    const viewerStreamKeys = validateViewerStreamKeys(value.viewerStreamKeys)
    if (viewerStreamKeys instanceof InputValidationFailure) return viewerStreamKeys
    const coordinates = validateCoordinates(value.latitude, value.longitude)
    if (coordinates instanceof InputValidationFailure) return coordinates
    const p2p = validateOptionalBoolean(value.p2p, "p2p")
    if (p2p instanceof InputValidationFailure) return p2p
    const fluxerVoice = validateOptionalBoolean(value.fluxerVoice, "fluxerVoice")
    if (fluxerVoice instanceof InputValidationFailure) return fluxerVoice
    const payload: GatewayVoiceStateUpdate = Object.freeze({
        guild_id: guildId,
        channel_id: channelId,
        ...(connectionId === undefined ? {} : { connection_id: connectionId }),
        self_mute: selfMute ?? false,
        self_deaf: selfDeaf ?? false,
        ...(selfVideo === undefined ? {} : { self_video: selfVideo }),
        ...(selfStream === undefined ? {} : { self_stream: selfStream }),
        ...(isMobile === undefined ? {} : { is_mobile: isMobile }),
        ...(viewerStreamKeys === undefined ? {} : { viewer_stream_keys: viewerStreamKeys }),
        ...(coordinates.latitude === undefined
            ? {}
            : { latitude: coordinates.latitude, longitude: coordinates.longitude }),
        ...(p2p === undefined ? {} : { p2p }),
        ...(fluxerVoice === undefined ? {} : { fluxer_voice: fluxerVoice }),
    })
    return checkVoicePayloadSize(payload) ?? payload
}

/** Validate default-API options passed to client.voice commands */
export function validateVoiceOptions(options: unknown): InputValidationFailure | undefined {
    if (options === undefined) return undefined
    if (!record(options)) return inputValidationFailure("options", "type", "Voice command options must be an object")
    return unsupportedKeyFailure(options, ["signal"], "options", "the voice command options")
}

/** Validate options passed to client.voice.disconnectAll, reading each property once */
export function validateVoiceDisconnectAll(
    options: unknown,
    allowSignal = false,
): { readonly shardId?: number } | InputValidationFailure {
    if (options === undefined) return {}
    if (!record(options))
        return inputValidationFailure("options", "type", "Voice disconnectAll options must be an object")
    const allowed = allowSignal ? ["shardId", "signal"] : ["shardId"]
    const unsupported = unsupportedKeyFailure(options, allowed, "options", "the voice disconnectAll options")
    if (unsupported) return unsupported
    const shardId = options.shardId
    if (shardId !== undefined) {
        if (typeof shardId !== "number" || !Number.isSafeInteger(shardId) || shardId < 0)
            return inputValidationFailure(
                "shardId",
                typeof shardId === "number" ? "range" : "type",
                "Shard IDs must be non-negative integers",
            )
        return { shardId }
    }
    return {}
}

/** Validate a nullable voice-state scope guildId (community decimal ID or null for private calls) */
export function validateVoiceScopeGuildId(value: unknown): string | null | InputValidationFailure {
    if (value === null) return null
    const guildId = inputId(value)
    if (guildId === undefined)
        return inputValidationFailure(
            "guildId",
            "format",
            "Guild IDs must be decimal strings, or null for private calls",
        )
    return guildId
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
