/**
 * Bidirectional persistent zstd-stream codec for one gateway WebSocket attempt, using Node's built-in node:zlib.
 * Invariant: Inbound decompression and outbound compression each serialize strictly FIFO so stream chunks never
 * interleave. Node 26 ignores maxOutputLength on streaming ZstdDecompress Transform instances, so a manual per-frame
 * byte counter destroys the decompressor immediately on overflow. Both streams use bounded window parameters and are
 * destroyed when the attempt ends so reconnects and resumes always start fresh streams.
 * Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import * as zlib from "node:zlib"
import { maxClientPayloadBytes } from "../protocol/gateway.js"
import { maxGatewayMessageBytes } from "./frames.js"

/** Fluxer gateway zstd stream parameters (fluxerapp/fluxer@75781bf9) */
const clientWindowLog = 14
const serverWindowLogMax = 21
const decompressChunkSize = 16_384

/** Why a zstd codec operation failed */
export type ZstdCodecErrorReason = "tooLarge" | "outboundTooLarge" | "corrupt" | "destroyed"

/** Failure raised by the per-attempt zstd stream codec */
export class ZstdCodecError extends Error {
    readonly reason: ZstdCodecErrorReason

    constructor(reason: ZstdCodecErrorReason, message: string, cause?: unknown) {
        super(message, cause === undefined ? undefined : { cause })
        this.name = "ZstdCodecError"
        this.reason = reason
    }
}

/** Settings for one per-attempt bidirectional zstd codec */
export interface ZstdCodecOptions {
    /** Largest decompressed UTF-8 frame allowed from the gateway */
    readonly maxDecompressedBytes?: number
    /** Largest raw UTF-8 payload allowed to the gateway, with framing headroom reserved for incompressible compressed output */
    readonly maxOutboundBytes?: number
}

/** One bidirectional persistent zstd stream pair bound to a single gateway WebSocket */
export interface ZstdCodec {
    /** Decompress one inbound binary WebSocket message in FIFO order, enforcing the decompressed byte ceiling */
    readonly decompress: (chunk: Uint8Array) => Promise<Buffer>
    /** Compress one outbound UTF-8 JSON payload in FIFO order and flush it as one binary frame */
    readonly compress: (utf8: string) => Promise<Buffer>
    /** Destroy both underlying streams immediately and reject any pending work */
    readonly destroy: () => void
}

const emptyBuffer = Buffer.alloc(0)

interface PendingFrame<I> {
    readonly input: I
    readonly resolve: (output: Buffer) => void
    readonly reject: (error: ZstdCodecError) => void
}

interface StreamQueueOptions<I> {
    readonly stream: zlib.ZstdCompress | zlib.ZstdDecompress
    readonly maxOutputBytes: number
    readonly overflowReason: ZstdCodecErrorReason
    readonly overflowMessage: string
    readonly corruptMessage: string
    readonly closedMessage: string
    readonly closedMidFrameMessage: string
    readonly flushMode: number | undefined
    readonly prepare: (input: I) => Uint8Array | ZstdCodecError
    readonly isDestroyed: () => boolean
    readonly destroyCodec: () => void
}

interface StreamQueue<I> {
    readonly enqueue: (input: I) => Promise<Buffer>
    readonly failAll: () => void
}

/** Persistent-listener FIFO queue over one zlib Transform stream, avoiding per-frame listener churn and extra Promises */
function createStreamQueue<I>(options: StreamQueueOptions<I>): StreamQueue<I> {
    const {
        stream,
        maxOutputBytes,
        overflowReason,
        overflowMessage,
        corruptMessage,
        closedMessage,
        closedMidFrameMessage,
        flushMode,
        prepare,
        isDestroyed,
        destroyCodec,
    } = options
    const queue: (PendingFrame<I> | undefined)[] = []
    let head = 0
    let queued = 0
    let active: PendingFrame<I> | undefined
    const pieces: Buffer[] = []
    let totalBytes = 0
    let pumping = false

    const dequeue = (): PendingFrame<I> | undefined => {
        if (queued === 0) return undefined
        const next = queue[head]
        queue[head] = undefined
        head++
        queued--
        if (queued === 0) {
            queue.length = 0
            head = 0
        } else if (head >= 64 && head * 2 >= queue.length) {
            queue.splice(0, head)
            head = 0
        }
        return next
    }

    const rejectQueued = (message: string) => {
        if (queued === 0) return
        const pending: PendingFrame<I>[] = []
        for (let index = head; index < queue.length; index++) {
            const item = queue[index]
            if (item !== undefined) pending.push(item)
        }
        queue.length = 0
        head = 0
        queued = 0
        for (const item of pending) item.reject(new ZstdCodecError("destroyed", message))
    }

    const failAll = () => {
        if (active !== undefined) {
            const current = active
            active = undefined
            pieces.length = 0
            totalBytes = 0
            current.reject(new ZstdCodecError("destroyed", closedMidFrameMessage))
        }
        rejectQueued(closedMessage)
    }

    // Persistent listeners avoid per-frame add/remove churn and keep post-close errors from becoming uncaught throws
    stream.on("data", (piece: Buffer) => {
        if (active === undefined) return
        totalBytes += piece.byteLength
        if (totalBytes > maxOutputBytes) {
            const current = active
            active = undefined
            pieces.length = 0
            totalBytes = 0
            current.reject(new ZstdCodecError(overflowReason, overflowMessage))
            destroyCodec()
            return
        }
        pieces.push(piece)
    })

    stream.on("error", (error: Error) => {
        if (active !== undefined) {
            const current = active
            active = undefined
            pieces.length = 0
            totalBytes = 0
            current.reject(new ZstdCodecError("corrupt", corruptMessage, error))
        }
        destroyCodec()
    })

    stream.on("close", () => {
        failAll()
        if (!isDestroyed()) destroyCodec()
    })

    const pump = () => {
        if (pumping) return
        pumping = true
        try {
            while (active === undefined && queued > 0) {
                const next = dequeue()!
                if (isDestroyed() || stream.destroyed) {
                    next.reject(new ZstdCodecError("destroyed", closedMessage))
                    continue
                }
                const prepared = prepare(next.input)
                if (prepared instanceof ZstdCodecError) {
                    next.reject(prepared)
                    continue
                }
                active = next
                pieces.length = 0
                totalBytes = 0
                try {
                    stream.write(prepared)
                    if (active === next && !isDestroyed() && !stream.destroyed) {
                        const onFlush = () => {
                            if (active !== next) return
                            const output =
                                pieces.length === 0
                                    ? emptyBuffer
                                    : pieces.length === 1
                                      ? pieces[0]!
                                      : Buffer.concat(pieces, totalBytes)
                            active = undefined
                            pieces.length = 0
                            totalBytes = 0
                            next.resolve(output)
                            pump()
                        }
                        if (flushMode === undefined) stream.flush(onFlush)
                        else stream.flush(flushMode, onFlush)
                    }
                } catch (error) {
                    if (active === next) {
                        active = undefined
                        pieces.length = 0
                        totalBytes = 0
                        next.reject(new ZstdCodecError("corrupt", corruptMessage, error))
                        destroyCodec()
                    }
                }
            }
        } finally {
            pumping = false
        }
    }

    const enqueue = (input: I): Promise<Buffer> => {
        if (isDestroyed() || stream.destroyed) {
            return Promise.reject(new ZstdCodecError("destroyed", closedMessage))
        }
        return new Promise<Buffer>((resolve, reject) => {
            queue.push({ input, resolve, reject })
            queued++
            if (active === undefined) pump()
        })
    }

    return { enqueue, failAll }
}

/** Create one persistent bidirectional zstd codec for a single gateway socket attempt */
export function createZstdCodec(options: ZstdCodecOptions = {}): ZstdCodec {
    const maxDecompressedBytes = options.maxDecompressedBytes ?? maxGatewayMessageBytes
    const maxOutboundBytes = options.maxOutboundBytes ?? maxClientPayloadBytes

    const compressor = zlib.createZstdCompress({
        params: { [zlib.constants.ZSTD_c_windowLog]: clientWindowLog },
    })
    const decompressor = zlib.createZstdDecompress({
        chunkSize: decompressChunkSize,
        params: { [zlib.constants.ZSTD_d_windowLogMax]: serverWindowLogMax },
    })

    let destroyed = false
    let inbound!: StreamQueue<Uint8Array>
    let outbound!: StreamQueue<string>

    const destroy = () => {
        if (destroyed) return
        destroyed = true
        inbound.failAll()
        outbound.failAll()
        if (!compressor.destroyed) compressor.destroy()
        if (!decompressor.destroyed) decompressor.destroy()
    }

    inbound = createStreamQueue<Uint8Array>({
        stream: decompressor,
        maxOutputBytes: maxDecompressedBytes,
        overflowReason: "tooLarge",
        overflowMessage: `Decompressed gateway frame exceeded ${maxDecompressedBytes} bytes`,
        corruptMessage: "Gateway zstd decompression failed",
        closedMessage: "Gateway zstd decompressor is closed",
        closedMidFrameMessage: "Gateway zstd decompressor closed before frame completed",
        flushMode: undefined,
        prepare: (chunk) => chunk,
        isDestroyed: () => destroyed,
        destroyCodec: destroy,
    })

    const maxCompressedOutboundBytes = maxOutboundBytes + Math.max(1_024, Math.ceil(maxOutboundBytes / 256) + 64)

    outbound = createStreamQueue<string>({
        stream: compressor,
        maxOutputBytes: maxCompressedOutboundBytes,
        overflowReason: "outboundTooLarge",
        overflowMessage: `Compressed outbound gateway frame exceeded ${maxCompressedOutboundBytes} bytes`,
        corruptMessage: "Gateway zstd compression failed",
        closedMessage: "Gateway zstd compressor is closed",
        closedMidFrameMessage: "Gateway zstd compressor closed before frame completed",
        flushMode: zlib.constants.ZSTD_e_flush,
        prepare: (utf8) => {
            if (Buffer.byteLength(utf8, "utf8") > maxOutboundBytes) {
                return new ZstdCodecError(
                    "outboundTooLarge",
                    `Outbound gateway payload exceeded ${maxOutboundBytes} UTF-8 bytes`,
                )
            }
            return Buffer.from(utf8, "utf8")
        },
        isDestroyed: () => destroyed,
        destroyCodec: destroy,
    })

    return {
        decompress: inbound.enqueue,
        compress: outbound.enqueue,
        destroy,
    }
}
