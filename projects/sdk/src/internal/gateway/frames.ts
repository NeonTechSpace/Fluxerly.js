/**
 * Inbound gateway frame decoding: Text frames to payloads, and HELLO, dispatch-envelope and READY validation.
 * Invariant: Each accepted message is decoded once and keeps its received byte length for downstream admission.
 * Binary frames, invalid JSON and envelopes missing required fields are protocol failures that name the field.
 * Size rule: The socket enforces maxGatewayMessageBytes before decoding text or parsing JSON, including fragmented
 * messages. This compatibility ceiling stays separate from Fluxer's outbound command limits, replay retention,
 * subscription byte accounting and actual heap usage. Local size and UTF-8 rejections are terminal protocol failures,
 * never transient network failures replayed through automatic recovery. Public limits and failure behavior are documented on the
 * default and native Client and on ConnectionError. Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import { maximumTimerMs } from "../clock.js"
import { Opcode } from "../protocol/gateway.js"
import type { SocketData } from "../transport/index.js"

/** Preserve the selected transport's 100 MiB compatibility ceiling explicitly.
 * Fluxer's outbound-command and replay-retention limits do not bound live inbound messages
 */
export const maxGatewayMessageBytes = 100 * 1024 * 1024

/** Safe facts about a rejected frame, recorded in ConnectionError details */
export interface FrameRejection {
    readonly rejected: true
    readonly detail: string
    readonly invalidUtf8?: true
    readonly opcode?: number
    readonly dispatch?: string
    readonly field?: string
}

/** One decoded frame with an integer opcode */
export interface Frame {
    readonly rejected: false
    readonly op: number
    /** The frame's d field, or undefined when it has none */
    readonly body: unknown
    /** The whole decoded frame, used only for unsafe payload logging */
    readonly payload: Readonly<Record<string, unknown>>
    /** Received UTF-8 byte length of the message */
    readonly bytes: number
}

const rejection = (value: Omit<FrameRejection, "rejected">): FrameRejection => ({ rejected: true, ...value })

/** Normalize WebSocket message payload data into a single Buffer */
export function socketDataToBuffer(data: SocketData): Buffer {
    return typeof data === "string"
        ? Buffer.from(data, "utf8")
        : Buffer.isBuffer(data)
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data)
            : data instanceof ArrayBuffer
              ? Buffer.from(data)
              : Buffer.from(
                    (data as Uint8Array).buffer,
                    (data as Uint8Array).byteOffset,
                    (data as Uint8Array).byteLength,
                )
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true })

/** Decode one UTF-8 JSON gateway message buffer into a frame, or reject it before any opcode handling */
export function decodeJsonBuffer(buffer: Buffer): Frame | FrameRejection {
    const bytes = buffer.byteLength
    let text: string
    try {
        text = utf8Decoder.decode(buffer)
    } catch {
        // allow-silent: Invalid UTF-8 in a received frame becomes a recorded protocol failure
        return rejection({ detail: "received a frame that is not valid UTF-8", invalidUtf8: true })
    }
    let payload: unknown
    try {
        payload = JSON.parse(text)
    } catch {
        // allow-silent: The returned rejection becomes a recorded protocol failure for the invalid JSON frame
        return rejection({ detail: "received a frame that is not valid JSON" })
    }
    if (typeof payload !== "object" || payload === null || !("op" in payload) || !Number.isInteger(payload.op))
        return rejection({ detail: "received a frame without an integer opcode", field: "op" })
    return {
        rejected: false,
        op: payload.op as number,
        body: "d" in payload ? payload.d : undefined,
        payload: payload as Readonly<Record<string, unknown>>,
        bytes,
    }
}

/** Decode one received message into a frame, or reject it before any opcode handling */
export function decodeFrame(data: SocketData, binary: boolean): Frame | FrameRejection {
    if (binary) return rejection({ detail: "received a binary frame" })
    return decodeJsonBuffer(socketDataToBuffer(data))
}

/** Validate HELLO and return its heartbeat interval in milliseconds */
export function readHello(body: unknown, receivedHello: boolean): number | FrameRejection {
    if (
        receivedHello ||
        typeof body !== "object" ||
        body === null ||
        !("heartbeat_interval" in body) ||
        typeof body.heartbeat_interval !== "number" ||
        !Number.isSafeInteger(body.heartbeat_interval) ||
        body.heartbeat_interval <= 0 ||
        body.heartbeat_interval > maximumTimerMs
    )
        return rejection({
            detail: receivedHello ? "received a second HELLO" : "received an invalid HELLO",
            opcode: Opcode.hello,
            field: receivedHello ? "op" : "d.heartbeat_interval",
        })
    return body.heartbeat_interval
}

/** Validated fields of a RATE_LIMITED dispatch payload */
export interface RateLimitedNotice {
    readonly rejected: false
    readonly opcode: number
    readonly retryAfterMs: number
    readonly meta: Readonly<Record<string, unknown>>
}

/** Validate a RATE_LIMITED dispatch payload: Non-negative integer opcode, finite non-negative retry_after and object meta */
export function readRateLimited(body: unknown): RateLimitedNotice | FrameRejection {
    if (typeof body !== "object" || body === null || Array.isArray(body))
        return rejection({
            detail: "received an invalid RATE_LIMITED payload",
            opcode: Opcode.dispatch,
            dispatch: "RATE_LIMITED",
            field: "d",
        })
    const payload = body as Readonly<Record<string, unknown>>
    const opcode = payload.opcode
    if (typeof opcode !== "number" || !Number.isSafeInteger(opcode) || opcode < 0)
        return rejection({
            detail: "received an invalid RATE_LIMITED payload",
            opcode: Opcode.dispatch,
            dispatch: "RATE_LIMITED",
            field: "d.opcode",
        })
    const retryAfter = payload.retry_after
    if (
        typeof retryAfter !== "number" ||
        !Number.isFinite(retryAfter) ||
        retryAfter < 0 ||
        retryAfter * 1_000 > maximumTimerMs
    )
        return rejection({
            detail: "received an invalid RATE_LIMITED payload",
            opcode: Opcode.dispatch,
            dispatch: "RATE_LIMITED",
            field: "d.retry_after",
        })
    const meta = payload.meta
    if (typeof meta !== "object" || meta === null || Array.isArray(meta))
        return rejection({
            detail: "received an invalid RATE_LIMITED payload",
            opcode: Opcode.dispatch,
            dispatch: "RATE_LIMITED",
            field: "d.meta",
        })
    return {
        rejected: false,
        opcode,
        retryAfterMs: Math.ceil(retryAfter * 1_000) || 0,
        meta: meta as Readonly<Record<string, unknown>>,
    }
}

/** A dispatch frame's sequence and type, or a sequence-less pre-session RATE_LIMITED notice */
export type DispatchEnvelope =
    | {
          readonly rejected: false
          readonly sequence: number
          readonly type: string
      }
    | {
          readonly rejected: false
          readonly sequence: null
          readonly type: "RATE_LIMITED"
          readonly rateLimit: RateLimitedNotice
      }

/** Validate that a dispatch arrived after HELLO with a non-negative sequence and a string type.
 * Fluxer sends a sequence-less RATE_LIMITED dispatch (no s) before READY when a bot Identify hits the per-shard
 * session-start limit (fluxer_gateway/src/fluxer_gateway/gateway/encode.gleam:53-68 and socket.gleam:722-737 at
 * 303b2e97), so omitted or null s is accepted only for RATE_LIMITED with a valid payload
 */
export function readDispatchEnvelope(
    payload: Readonly<Record<string, unknown>>,
    receivedHello: boolean,
): DispatchEnvelope | FrameRejection {
    if (!receivedHello)
        return rejection({
            detail: "received a dispatch before HELLO",
            opcode: Opcode.dispatch,
            field: "op",
        })
    const sequence = payload.s
    const type = payload.t
    const hasType = "t" in payload && typeof type === "string"
    const validSequence =
        "s" in payload && typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence >= 0
    const sequenceLessRateLimited =
        hasType && type === "RATE_LIMITED" && (!("s" in payload) || sequence === undefined || sequence === null)
    if (sequenceLessRateLimited) {
        const rateLimit = readRateLimited(payload.d)
        if (rateLimit.rejected) return rateLimit
        return { rejected: false, sequence: null, type, rateLimit }
    }
    if (!validSequence || !hasType)
        return rejection({
            detail: "received a dispatch without a valid sequence and type",
            opcode: Opcode.dispatch,
            field: !validSequence ? "s" : "t",
        })
    return { rejected: false, sequence, type }
}

/** Validate READY for a fresh session and return its session ID.
 * READY is invalid when a session is already ready or resuming, or when it names a different shard than requested
 */
export function readReady(
    body: unknown,
    state: {
        readonly receivedReady: boolean
        readonly resuming: boolean
        readonly shard: readonly [number, number] | undefined
    },
): string | FrameRejection {
    const { receivedReady, resuming, shard } = state
    const sessionId =
        typeof body === "object" &&
        body !== null &&
        "session_id" in body &&
        typeof body.session_id === "string" &&
        body.session_id
            ? body.session_id
            : undefined
    if (
        receivedReady ||
        resuming ||
        sessionId === undefined ||
        (shard !== undefined &&
            (!("shard" in (body as object)) ||
                !Array.isArray((body as { shard: unknown }).shard) ||
                (body as { shard: unknown[] }).shard.length !== 2 ||
                (body as { shard: unknown[] }).shard[0] !== shard[0] ||
                (body as { shard: unknown[] }).shard[1] !== shard[1]))
    )
        return rejection({
            detail: receivedReady
                ? "received a second READY"
                : resuming
                  ? "received READY while resuming"
                  : "received an invalid READY",
            opcode: Opcode.dispatch,
            dispatch: "READY",
            field: receivedReady || resuming ? "t" : sessionId === undefined ? "d.session_id" : "d.shard",
        })
    return sessionId
}
