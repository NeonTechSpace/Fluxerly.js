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
    /** Largest raw UTF-8 and compressed wire frame allowed to the gateway */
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

    // Persistent listeners keep destroy() or post-close stream errors from becoming uncaught EventEmitter throws
    compressor.on("error", () => {})
    decompressor.on("error", () => {})

    let destroyed = false
    let decompressTail: Promise<void> = Promise.resolve()
    let compressTail: Promise<void> = Promise.resolve()

    const destroy = () => {
        if (destroyed) return
        destroyed = true
        if (!compressor.destroyed) compressor.destroy()
        if (!decompressor.destroyed) decompressor.destroy()
    }

    const decompressOne = (chunk: Uint8Array): Promise<Buffer> =>
        new Promise<Buffer>((resolve, reject) => {
            if (destroyed || decompressor.destroyed) {
                reject(new ZstdCodecError("destroyed", "Gateway zstd decompressor is closed"))
                return
            }
            const pieces: Buffer[] = []
            let totalBytes = 0
            let settled = false

            const cleanup = () => {
                decompressor.off("data", onData)
                decompressor.off("error", onError)
                decompressor.off("close", onClose)
            }

            const onData = (piece: Buffer) => {
                if (settled) return
                totalBytes += piece.byteLength
                if (totalBytes > maxDecompressedBytes) {
                    settled = true
                    cleanup()
                    destroy()
                    reject(
                        new ZstdCodecError(
                            "tooLarge",
                            `Decompressed gateway frame exceeded ${maxDecompressedBytes} bytes`,
                        ),
                    )
                    return
                }
                pieces.push(piece)
            }

            const onError = (error: Error) => {
                if (settled) return
                settled = true
                cleanup()
                destroy()
                reject(new ZstdCodecError("corrupt", "Gateway zstd decompression failed", error))
            }

            const onClose = () => {
                if (settled) return
                settled = true
                cleanup()
                reject(new ZstdCodecError("destroyed", "Gateway zstd decompressor closed before frame completed"))
            }

            decompressor.on("data", onData)
            decompressor.once("error", onError)
            decompressor.once("close", onClose)

            try {
                decompressor.write(chunk)
                if (!settled && !decompressor.destroyed) {
                    decompressor.flush(() => {
                        if (settled) return
                        settled = true
                        cleanup()
                        resolve(pieces.length === 1 ? pieces[0]! : Buffer.concat(pieces, totalBytes))
                    })
                }
            } catch (error) {
                if (settled) return
                settled = true
                cleanup()
                destroy()
                reject(new ZstdCodecError("corrupt", "Gateway zstd decompression failed", error))
            }
        })

    const compressOne = (utf8: string): Promise<Buffer> =>
        new Promise<Buffer>((resolve, reject) => {
            if (destroyed || compressor.destroyed) {
                reject(new ZstdCodecError("destroyed", "Gateway zstd compressor is closed"))
                return
            }
            const raw = Buffer.from(utf8, "utf8")
            if (raw.byteLength > maxOutboundBytes) {
                reject(
                    new ZstdCodecError(
                        "outboundTooLarge",
                        `Outbound gateway payload exceeded ${maxOutboundBytes} UTF-8 bytes`,
                    ),
                )
                return
            }

            const pieces: Buffer[] = []
            let totalBytes = 0
            let settled = false

            const cleanup = () => {
                compressor.off("data", onData)
                compressor.off("error", onError)
                compressor.off("close", onClose)
            }

            const onData = (piece: Buffer) => {
                if (settled) return
                totalBytes += piece.byteLength
                if (totalBytes > maxOutboundBytes) {
                    settled = true
                    cleanup()
                    destroy()
                    reject(
                        new ZstdCodecError(
                            "outboundTooLarge",
                            `Compressed outbound gateway frame exceeded ${maxOutboundBytes} bytes`,
                        ),
                    )
                    return
                }
                pieces.push(piece)
            }

            const onError = (error: Error) => {
                if (settled) return
                settled = true
                cleanup()
                destroy()
                reject(new ZstdCodecError("corrupt", "Gateway zstd compression failed", error))
            }

            const onClose = () => {
                if (settled) return
                settled = true
                cleanup()
                reject(new ZstdCodecError("destroyed", "Gateway zstd compressor closed before frame completed"))
            }

            compressor.on("data", onData)
            compressor.once("error", onError)
            compressor.once("close", onClose)

            try {
                compressor.write(raw)
                if (!settled && !compressor.destroyed) {
                    compressor.flush(zlib.constants.ZSTD_e_flush, () => {
                        if (settled) return
                        settled = true
                        cleanup()
                        resolve(pieces.length === 1 ? pieces[0]! : Buffer.concat(pieces, totalBytes))
                    })
                }
            } catch (error) {
                if (settled) return
                settled = true
                cleanup()
                destroy()
                reject(new ZstdCodecError("corrupt", "Gateway zstd compression failed", error))
            }
        })

    return {
        decompress: (chunk) => {
            const next = decompressTail.then(() => decompressOne(chunk))
            // allow-silent: The returned next promise delivers the rejection to the caller; the tail only preserves FIFO ordering
            decompressTail = next.then(
                () => undefined,
                () => undefined,
            )
            return next
        },
        compress: (utf8) => {
            const next = compressTail.then(() => compressOne(utf8))
            // allow-silent: The returned next promise delivers the rejection to the caller; the tail only preserves FIFO ordering
            compressTail = next.then(
                () => undefined,
                () => undefined,
            )
            return next
        },
        destroy,
    }
}
