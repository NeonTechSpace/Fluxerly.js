import * as zlib from "node:zlib"
import { EventEmitter } from "node:events"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Redacted from "effect/Redacted"
import { describe, expect, test, vi } from "vitest"
import type { LogRecord } from "../../src/logging.js"
import { commandPacer, commandSender, type SubmitFailure } from "../../src/internal/gateway/commands.js"
import { gatewayConfiguration } from "../../src/internal/gateway/options.js"
import { routeDispatch } from "../../src/internal/gateway/dispatch-table.js"
import { runGatewaySession, type AttemptFailure, type Session } from "../../src/internal/gateway/session.js"
import { createZstdCodec, ZstdCodecError } from "../../src/internal/gateway/zstd.js"
import { gatewayUrl } from "../../src/internal/instance.js"
import { loggingConfiguration } from "../../src/internal/logging.js"
import { decodeMessage } from "../../src/internal/message.js"
import { PresenceOwner } from "../../src/internal/presence.js"
import { CloseCode, Opcode } from "../../src/internal/protocol/gateway.js"
import { SocketState, type GatewaySocket, type SocketData } from "../../src/internal/transport/index.js"
import type { EventName } from "../../src/events.js"

function makeServerZstdPair() {
    const encoder = zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_windowLog]: 14 } })
    const decoder = zlib.createZstdDecompress({
        chunkSize: 16_384,
        params: { [zlib.constants.ZSTD_d_windowLogMax]: 21 },
    })
    encoder.on("error", () => {})
    decoder.on("error", () => {})

    let encodeTail: Promise<void> = Promise.resolve()
    let decodeTail: Promise<void> = Promise.resolve()

    const encode = (payload: string | Buffer): Promise<Buffer> => {
        const next = encodeTail.then(
            () =>
                new Promise<Buffer>((resolve, reject) => {
                    const chunks: Buffer[] = []
                    const onData = (chunk: Buffer) => chunks.push(chunk)
                    const onError = (error: Error) => {
                        cleanup()
                        reject(error)
                    }
                    const cleanup = () => {
                        encoder.off("data", onData)
                        encoder.off("error", onError)
                    }
                    encoder.on("data", onData)
                    encoder.once("error", onError)
                    encoder.write(typeof payload === "string" ? Buffer.from(payload, "utf8") : payload)
                    encoder.flush(zlib.constants.ZSTD_e_flush, () => {
                        cleanup()
                        resolve(Buffer.concat(chunks))
                    })
                }),
        )
        encodeTail = next.then(
            () => undefined,
            () => undefined,
        )
        return next
    }

    const decode = (chunk: Uint8Array): Promise<Buffer> => {
        const next = decodeTail.then(
            () =>
                new Promise<Buffer>((resolve, reject) => {
                    const chunks: Buffer[] = []
                    const onData = (piece: Buffer) => chunks.push(piece)
                    const onError = (error: Error) => {
                        cleanup()
                        reject(error)
                    }
                    const cleanup = () => {
                        decoder.off("data", onData)
                        decoder.off("error", onError)
                    }
                    decoder.on("data", onData)
                    decoder.once("error", onError)
                    decoder.write(chunk)
                    decoder.flush(() => {
                        cleanup()
                        resolve(Buffer.concat(chunks))
                    })
                }),
        )
        decodeTail = next.then(
            () => undefined,
            () => undefined,
        )
        return next
    }

    return {
        encode,
        decode,
        destroy: () => {
            encoder.destroy()
            decoder.destroy()
        },
    }
}

class MockSocket extends EventEmitter implements GatewaySocket {
    readyState: number = SocketState.open
    readonly sent: Array<string | Uint8Array> = []
    onSend?: (data: string | Uint8Array) => void

    send(data: string | Uint8Array, callback: (error?: Error) => void): void {
        this.sent.push(data)
        callback()
        this.onSend?.(data)
    }

    close(code: number): void {
        if (this.readyState === SocketState.closed) return
        this.readyState = SocketState.closed
        this.emit("close", code)
    }

    terminate(): void {
        this.close(CloseCode.abnormal)
    }

    deliver(data: SocketData, binary: boolean): void {
        this.emit("message", data, binary)
    }
}

const sampleGuildCreateBody = () => ({
    id: "100",
    properties: {
        id: "100",
        name: "Test Guild",
        owner_id: "1",
        features: [],
    },
    voice_states: [
        {
            guild_id: "100",
            channel_id: "200",
            user_id: "300",
            connection_id: "conn-alpha",
            mute: false,
            deaf: false,
            self_mute: true,
            self_deaf: false,
            self_video: false,
            self_stream: false,
            is_mobile: false,
            suppress: false,
        },
    ],
})

describe("gateway zstd-stream options and URL", () => {
    test("gatewayUrl appends compress=zstd-stream and stream=1 only when enabled", () => {
        expect(gatewayUrl("wss://gateway.fluxer.app")).toBe("wss://gateway.fluxer.app/?v=1&encoding=json")
        expect(gatewayUrl("wss://gateway.fluxer.app", false)).toBe("wss://gateway.fluxer.app/?v=1&encoding=json")
        expect(gatewayUrl("wss://gateway.fluxer.app", "zstd-stream")).toBe(
            "wss://gateway.fluxer.app/?v=1&encoding=json&compress=zstd-stream&stream=1",
        )
    })

    test("gatewayConfiguration defaults compress to false, accepts zstd-stream and rejects invalid values", () => {
        const defaults = gatewayConfiguration(undefined, [])
        expect(defaults).not.toBeInstanceOf(Error)
        if (!(defaults instanceof Error)) expect(defaults.compress).toBe(false)

        const enabled = gatewayConfiguration({ compress: "zstd-stream" }, [])
        expect(enabled).not.toBeInstanceOf(Error)
        if (!(enabled instanceof Error)) expect(enabled.compress).toBe("zstd-stream")

        const invalid = gatewayConfiguration({ compress: "zlib-stream" }, [])
        expect(invalid).toMatchObject({ _tag: "ConfigurationError", field: "compress" })
    })
})

describe("createZstdCodec bidirectional stream and bomb protection", () => {
    test("compresses and decompresses multiple frames over one persistent stream in strict FIFO order", async () => {
        const codec = createZstdCodec({ maxDecompressedBytes: 64_000, maxOutboundBytes: 16_384 })
        const peer = makeServerZstdPair()
        try {
            const messages = Array.from({ length: 12 }, (_, index) =>
                JSON.stringify({ op: 0, s: index + 1, t: "MESSAGE_CREATE", d: { index, text: "hello ".repeat(20) } }),
            )
            // Fire outbound compressions concurrently and verify FIFO decompression matches exact order
            const wireFrames = await Promise.all(messages.map((message) => codec.compress(message)))
            for (const [index, frame] of wireFrames.entries()) {
                expect(frame.byteLength).toBeGreaterThan(0)
                const decoded = (await peer.decode(frame)).toString("utf8")
                expect(decoded).toBe(messages[index])
            }

            // Fire inbound decompressions concurrently and verify FIFO order
            const serverFrames = await Promise.all(messages.map((message) => peer.encode(message)))
            const inbound = await Promise.all(serverFrames.map((frame) => codec.decompress(frame)))
            expect(inbound.map((buf) => buf.toString("utf8"))).toEqual(messages)
        } finally {
            codec.destroy()
            peer.destroy()
        }
    })

    test("aborts decompression immediately on zstd bomb overflow and destroys codec", async () => {
        const codec = createZstdCodec({ maxDecompressedBytes: 32_768, maxOutboundBytes: 16_384 })
        const peer = makeServerZstdPair()
        try {
            const first = await peer.encode(JSON.stringify({ op: 10, d: { heartbeat_interval: 41_250 } }))
            expect((await codec.decompress(first)).toString("utf8")).toContain("heartbeat_interval")

            // 1 MiB highly compressible payload compresses to ~256 bytes on wire
            const bomb = await peer.encode(Buffer.alloc(1_048_576, 65))
            expect(bomb.byteLength).toBeLessThan(1_024)

            await expect(codec.decompress(bomb)).rejects.toSatisfy(
                (error: unknown) => error instanceof ZstdCodecError && error.reason === "tooLarge",
            )
            // Subsequent calls fail immediately because the codec was destroyed
            await expect(codec.compress('{"op":1,"d":null}')).rejects.toSatisfy(
                (error: unknown) => error instanceof ZstdCodecError && error.reason === "destroyed",
            )
        } finally {
            codec.destroy()
            peer.destroy()
        }
    })

    test("rejects corrupt zstd data and outbound payloads exceeding maxOutboundBytes", async () => {
        const codec = createZstdCodec({ maxDecompressedBytes: 64_000, maxOutboundBytes: 128 })
        try {
            await expect(codec.compress("x".repeat(129))).rejects.toSatisfy(
                (error: unknown) => error instanceof ZstdCodecError && error.reason === "outboundTooLarge",
            )
            await expect(codec.decompress(Buffer.from([0xde, 0xad, 0xbe, 0xef]))).rejects.toSatisfy(
                (error: unknown) => error instanceof ZstdCodecError && error.reason === "corrupt",
            )
        } finally {
            codec.destroy()
        }
    })
})

describe("GUILD_CREATE byte double-charging split", () => {
    test("splits frame bytes between guildCreate and voiceStateSnapshot so total never exceeds frameBytes", () => {
        const emitted: Array<{ event: EventName; bytes: number | undefined }> = []
        const body = sampleGuildCreateBody()
        const frameBytes = Buffer.byteLength(JSON.stringify({ op: 0, s: 1, t: "GUILD_CREATE", d: body }))

        const result = routeDispatch(
            "GUILD_CREATE",
            body,
            { messageDecoder: (raw) => decodeMessage(raw), inviteBase: "https://fluxer.gg" },
            {
                emit: (event, _value, bytes) => emitted.push({ event, bytes }),
                bytes: frameBytes,
            },
        )
        expect(result.kind).toBe("delivered")
        expect(emitted).toHaveLength(2)
        expect(emitted[0]!.event).toBe("guildCreate")
        expect(emitted[1]!.event).toBe("voiceStateSnapshot")
        expect(emitted[0]!.bytes).toBeGreaterThan(0)
        expect(emitted[1]!.bytes).toBeGreaterThan(0)
        expect(emitted[0]!.bytes! + emitted[1]!.bytes!).toBeLessThanOrEqual(frameBytes)
        expect(emitted[0]!.bytes! + emitted[1]!.bytes!).toBe(frameBytes)
    })

    test("keeps full frameBytes when GUILD_CREATE omits voice_states and splits cleanly for empty or tiny frames", () => {
        const withoutVoice = {
            id: "100",
            properties: {
                id: "100",
                name: "Test Guild",
                owner_id: "1",
                features: [],
            },
        }
        const singleFrameBytes = Buffer.byteLength(JSON.stringify({ op: 0, s: 1, t: "GUILD_CREATE", d: withoutVoice }))
        const singleEmitted: Array<{ event: EventName; bytes: number | undefined }> = []
        const singleResult = routeDispatch(
            "GUILD_CREATE",
            withoutVoice,
            { messageDecoder: (raw) => decodeMessage(raw), inviteBase: "https://fluxer.gg" },
            {
                emit: (event, _value, bytes) => singleEmitted.push({ event, bytes }),
                bytes: singleFrameBytes,
            },
        )
        expect(singleResult.kind).toBe("delivered")
        expect(singleEmitted).toEqual([{ event: "guildCreate", bytes: singleFrameBytes }])

        const emptyVoice = { ...withoutVoice, voice_states: [] }
        const emptyVoiceFrameBytes = Buffer.byteLength(
            JSON.stringify({ op: 0, s: 2, t: "GUILD_CREATE", d: emptyVoice }),
        )
        const emptyVoiceEmitted: Array<{ event: EventName; bytes: number | undefined }> = []
        routeDispatch(
            "GUILD_CREATE",
            emptyVoice,
            { messageDecoder: (raw) => decodeMessage(raw), inviteBase: "https://fluxer.gg" },
            {
                emit: (event, _value, bytes) => emptyVoiceEmitted.push({ event, bytes }),
                bytes: emptyVoiceFrameBytes,
            },
        )
        expect(emptyVoiceEmitted).toHaveLength(2)
        expect(emptyVoiceEmitted[0]!.bytes).toBeGreaterThan(0)
        expect(emptyVoiceEmitted[1]!.bytes).toBeGreaterThan(0)
        expect(emptyVoiceEmitted[0]!.bytes! + emptyVoiceEmitted[1]!.bytes!).toBe(emptyVoiceFrameBytes)

        const tinyEmitted: Array<{ event: EventName; bytes: number | undefined }> = []
        routeDispatch(
            "GUILD_CREATE",
            sampleGuildCreateBody(),
            { messageDecoder: (raw) => decodeMessage(raw), inviteBase: "https://fluxer.gg" },
            {
                emit: (event, _value, bytes) => tinyEmitted.push({ event, bytes }),
                bytes: 10,
            },
        )
        expect(tinyEmitted).toHaveLength(2)
        expect(tinyEmitted[0]!.bytes).toBeGreaterThan(0)
        expect(tinyEmitted[1]!.bytes).toBeGreaterThan(0)
        expect(tinyEmitted[0]!.bytes! + tinyEmitted[1]!.bytes!).toBe(10)
    })
})

describe("runGatewaySession with zstd-stream", () => {
    test("completes bidirectional zstd handshake, splits GUILD_CREATE bytes, and resets streams on reconnect", async () => {
        const runAttempt = async (session: Session, expectMode: "identify" | "resume") => {
            const peer = makeServerZstdPair()
            const socket = new MockSocket()
            const dispatches: Array<{ event: EventName; bytes: number }> = []
            const clientCommands: unknown[] = []
            let readyMode: "identify" | "resume" | undefined

            socket.onSend = (wire) => {
                expect(wire).toBeInstanceOf(Uint8Array)
                void peer.decode(wire as Uint8Array).then(async (plain) => {
                    const parsed = JSON.parse(plain.toString("utf8")) as { op: number }
                    clientCommands.push(parsed)
                    if (parsed.op === Opcode.identify) {
                        socket.deliver(
                            await peer.encode(
                                JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "session-zstd-1" } }),
                            ),
                            true,
                        )
                        socket.deliver(
                            await peer.encode(
                                JSON.stringify({ op: 0, s: 2, t: "GUILD_CREATE", d: sampleGuildCreateBody() }),
                            ),
                            true,
                        )
                        // End session cleanly after dispatch arrives
                        setTimeout(() => socket.close(CloseCode.goingAway), 10)
                    } else if (parsed.op === Opcode.resume) {
                        socket.deliver(await peer.encode(JSON.stringify({ op: 0, s: 3, t: "RESUMED", d: {} })), true)
                        setTimeout(() => socket.close(CloseCode.goingAway), 10)
                    }
                })
            }

            const exit = await Effect.runPromiseExit(
                runGatewaySession({
                    messageDecoder: (raw) => decodeMessage(raw),
                    url: gatewayUrl("wss://gateway.fluxer.app", "zstd-stream"),
                    token: Redacted.make("test-token"),
                    session,
                    timeoutMs: 5_000,
                    compress: "zstd-stream",
                    onReady: (mode) => {
                        readyMode = mode
                    },
                    onLatency: () => {},
                    onRecovering: () => {},
                    onDispatch: (event, _value, bytes) => dispatches.push({ event, bytes }),
                    sockets: () => {
                        queueMicrotask(() => {
                            void peer
                                .encode(JSON.stringify({ op: Opcode.hello, d: { heartbeat_interval: 41_250 } }))
                                .then((buf) => socket.deliver(buf, true))
                        })
                        return socket
                    },
                }),
            )

            peer.destroy()
            expect(Exit.isFailure(exit)).toBe(true)
            expect(readyMode).toBe(expectMode)
            return { clientCommands, dispatches }
        }

        const session: Session = { id: undefined, sequence: null }
        const first = await runAttempt(session, "identify")
        expect(first.clientCommands.some((cmd) => (cmd as { op: number }).op === Opcode.identify)).toBe(true)
        expect(first.dispatches.map((entry) => entry.event)).toEqual(["guildCreate", "voiceStateSnapshot"])
        const expectedFrameBytes = Buffer.byteLength(
            JSON.stringify({ op: 0, s: 2, t: "GUILD_CREATE", d: sampleGuildCreateBody() }),
        )
        expect(first.dispatches[0]!.bytes + first.dispatches[1]!.bytes).toBe(expectedFrameBytes)

        // Second attempt (resume) must start fresh zstd streams without stream state corruption from attempt 1
        const second = await runAttempt(session, "resume")
        expect(second.clientCommands.some((cmd) => (cmd as { op: number }).op === Opcode.resume)).toBe(true)
    })

    test.each([
        { problem: "invalid JSON", body: Buffer.from("{"), retry: true },
        { problem: "missing opcode", body: Buffer.from("{}"), retry: true },
        { problem: "invalid UTF-8", body: Buffer.from([0xc3, 0x28]), retry: false },
    ])("classifies $problem the same after decompression", async ({ body, retry }) => {
        const peer = makeServerZstdPair()
        const socket = new MockSocket()
        try {
            const wire = await peer.encode(body)
            const failure = await Effect.runPromise(
                Effect.flip(
                    runGatewaySession({
                        messageDecoder: (raw) => decodeMessage(raw),
                        url: gatewayUrl("wss://gateway.fluxer.app", "zstd-stream"),
                        token: Redacted.make("test-token"),
                        session: { id: undefined, sequence: null },
                        timeoutMs: 5_000,
                        compress: "zstd-stream",
                        onReady: () => {},
                        onLatency: () => {},
                        onRecovering: () => {},
                        onDispatch: () => {},
                        sockets: () => {
                            queueMicrotask(() => socket.deliver(wire, true))
                            return socket
                        },
                    }),
                ),
            )
            expect(failure).toMatchObject({
                end: "protocol",
                retry,
                resetSession: retry,
                failure: { status: retry ? null : CloseCode.invalidPayload },
            })
        } finally {
            peer.destroy()
        }
    })

    test("rejects text frames and zstd bombs on zstd-stream sessions as terminal protocol failures", async () => {
        const textSocket = new MockSocket()
        const textExit = await Effect.runPromiseExit(
            runGatewaySession({
                messageDecoder: (raw) => decodeMessage(raw),
                url: gatewayUrl("wss://gateway.fluxer.app", "zstd-stream"),
                token: Redacted.make("test-token"),
                session: { id: undefined, sequence: null },
                timeoutMs: 5_000,
                compress: "zstd-stream",
                onReady: () => {},
                onLatency: () => {},
                onRecovering: () => {},
                onDispatch: () => {},
                sockets: () => {
                    queueMicrotask(() =>
                        textSocket.deliver(
                            JSON.stringify({ op: Opcode.hello, d: { heartbeat_interval: 41_250 } }),
                            false,
                        ),
                    )
                    return textSocket
                },
            }),
        )
        expect(Exit.isFailure(textExit)).toBe(true)
        if (Exit.isFailure(textExit)) {
            const failure = textExit.cause.reasons[0]
            expect(failure?._tag).toBe("Fail")
            if (failure?._tag === "Fail") {
                const attempt = failure.error as AttemptFailure
                expect(attempt.retry).toBe(false)
                expect(attempt.end).toBe("protocol")
            }
        }

        // Bomb test with tight internal ceiling
        const bombPeer = makeServerZstdPair()
        const bombSocket = new MockSocket()
        const bombExit = await Effect.runPromiseExit(
            runGatewaySession({
                messageDecoder: (raw) => decodeMessage(raw),
                url: gatewayUrl("wss://gateway.fluxer.app", "zstd-stream"),
                token: Redacted.make("test-token"),
                session: { id: undefined, sequence: null },
                timeoutMs: 5_000,
                compress: "zstd-stream",
                maxDecompressedBytes: 32_768,
                onReady: () => {},
                onLatency: () => {},
                onRecovering: () => {},
                onDispatch: () => {},
                sockets: () => {
                    queueMicrotask(() => {
                        void bombPeer.encode(Buffer.alloc(512 * 1024, 65)).then((buf) => bombSocket.deliver(buf, true))
                    })
                    return bombSocket
                },
            }),
        )
        bombPeer.destroy()
        expect(Exit.isFailure(bombExit)).toBe(true)
        if (Exit.isFailure(bombExit)) {
            const failure = bombExit.cause.reasons[0]
            expect(failure?._tag).toBe("Fail")
            if (failure?._tag === "Fail") {
                const attempt = failure.error as AttemptFailure
                expect(attempt.retry).toBe(false)
                expect(attempt.end).toBe("protocol")
                expect(attempt.failure).toMatchObject({ _tag: "ConnectionError", status: CloseCode.messageTooBig })
            }
        }
    })

    test("treats local invalid UTF-8 on non-ws sockets as non-retryable 1007 and destroys zstd codec on sync socket throw", async () => {
        // 1. Non-ws socket delivering invalid UTF-8 text frame fails with retry: false and status 1007
        const utf8Socket = new MockSocket()
        const utf8Exit = await Effect.runPromiseExit(
            runGatewaySession({
                messageDecoder: (raw) => decodeMessage(raw),
                url: gatewayUrl("wss://gateway.fluxer.app"),
                token: Redacted.make("test-token"),
                session: { id: undefined, sequence: null },
                timeoutMs: 5_000,
                onReady: () => {},
                onLatency: () => {},
                onRecovering: () => {},
                onDispatch: () => {},
                sockets: () => {
                    queueMicrotask(() => utf8Socket.deliver(Buffer.from([0xc3, 0x28]), false))
                    return utf8Socket
                },
            }),
        )
        expect(Exit.isFailure(utf8Exit)).toBe(true)
        if (Exit.isFailure(utf8Exit)) {
            const failure = utf8Exit.cause.reasons[0]
            expect(failure?._tag).toBe("Fail")
            if (failure?._tag === "Fail") {
                const attempt = failure.error as AttemptFailure
                expect(attempt.retry).toBe(false)
                expect(attempt.end).toBe("protocol")
                expect(attempt.failure).toMatchObject({
                    _tag: "ConnectionError",
                    phase: "gateway",
                    reason: "protocol",
                    status: CloseCode.invalidPayload,
                })
            }
        }

        // 2. Synchronous throw from sockets(url, ...) destroys the allocated zstd codec before rethrowing
        const zstdModule = await import("../../src/internal/gateway/zstd.js")
        const destroySpies: Array<ReturnType<typeof vi.spyOn>> = []
        const originalCreate = zstdModule.createZstdCodec
        const createSpy = vi.spyOn(zstdModule, "createZstdCodec").mockImplementation((options) => {
            const codec = originalCreate(options)
            destroySpies.push(vi.spyOn(codec, "destroy"))
            return codec
        })
        try {
            const syncBoom = new Error("sync socket constructor boom")
            const throwExit = await Effect.runPromiseExit(
                runGatewaySession({
                    messageDecoder: (raw) => decodeMessage(raw),
                    url: gatewayUrl("wss://gateway.fluxer.app", "zstd-stream"),
                    token: Redacted.make("test-token"),
                    session: { id: undefined, sequence: null },
                    timeoutMs: 5_000,
                    compress: "zstd-stream",
                    onReady: () => {},
                    onLatency: () => {},
                    onRecovering: () => {},
                    onDispatch: () => {},
                    sockets: () => {
                        throw syncBoom
                    },
                }),
            )
            expect(Exit.isFailure(throwExit)).toBe(true)
            expect(destroySpies).toHaveLength(1)
            expect(destroySpies[0]).toHaveBeenCalledTimes(1)
        } finally {
            createSpy.mockRestore()
        }
    })

    test("fails gateway.send without logging gateway.commandSent when a zstd-stream socket closes mid-compression", async () => {
        const logRecords: LogRecord[] = []
        const logger = loggingConfiguration(
            { level: "debug", sink: (record: LogRecord) => void logRecords.push(record) },
            false,
        )
        if (logger instanceof Error) throw logger

        const peer = makeServerZstdPair()
        const socket = new MockSocket()
        const zstdModule = await import("../../src/internal/gateway/zstd.js")
        const originalCreate = zstdModule.createZstdCodec

        let pauseNextCompress = false
        let onCompressPaused: (() => void) | undefined
        let releasePaused: (() => void) | undefined
        let rejectPaused: ((error: Error) => void) | undefined

        const createSpy = vi.spyOn(zstdModule, "createZstdCodec").mockImplementation((options) => {
            const inner = originalCreate(options)
            return {
                decompress: (chunk) => inner.decompress(chunk),
                compress: (utf8) => {
                    if (!pauseNextCompress) return inner.compress(utf8)
                    pauseNextCompress = false
                    return new Promise<Buffer>((resolve, reject) => {
                        releasePaused = () => {
                            releasePaused = undefined
                            rejectPaused = undefined
                            void inner.compress(utf8).then(resolve, reject)
                        }
                        rejectPaused = (error) => {
                            releasePaused = undefined
                            rejectPaused = undefined
                            reject(error)
                        }
                        onCompressPaused?.()
                    })
                },
                destroy: () => {
                    inner.destroy()
                    rejectPaused?.(
                        new ZstdCodecError("destroyed", "Gateway zstd compressor closed before frame completed"),
                    )
                },
            }
        })

        let submitFn:
            | ((
                  op: number,
                  d: unknown,
                  sent?: () => void,
                  logApplication?: boolean,
              ) => Effect.Effect<void, SubmitFailure>)
            | undefined
        let resolveAttached!: () => void
        const attached = new Promise<void>((resolve) => {
            resolveAttached = resolve
        })

        const decodedCommands: Array<{ op: number; d: unknown }> = []
        let pendingDecode: Promise<void> = Promise.resolve()
        socket.onSend = (wire) => {
            pendingDecode = pendingDecode.then(async () => {
                const plain = await peer.decode(wire as Uint8Array)
                if (plain.byteLength === 0) return
                const parsed = JSON.parse(plain.toString("utf8")) as { op: number; d: unknown }
                decodedCommands.push(parsed)
                if (parsed.op === Opcode.identify) {
                    socket.deliver(
                        await peer.encode(
                            JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "session-zstd-send" } }),
                        ),
                        true,
                    )
                }
            })
        }

        const sessionFiber = Effect.runFork(
            runGatewaySession({
                messageDecoder: (raw) => decodeMessage(raw),
                url: gatewayUrl("wss://gateway.fluxer.app", "zstd-stream"),
                token: Redacted.make("test-token"),
                session: { id: undefined, sequence: null },
                timeoutMs: 5_000,
                compress: "zstd-stream",
                observer: {
                    logger,
                    shardId: 0,
                    onMalformedDispatch: "skip",
                    invalidate: () => {},
                },
                application: {
                    attach: (submit) => {
                        submitFn = submit
                        resolveAttached()
                    },
                    detach: () => {},
                },
                onReady: () => {},
                onLatency: () => {},
                onRecovering: () => {},
                onDispatch: () => {},
                sockets: () => {
                    queueMicrotask(() => {
                        void peer
                            .encode(JSON.stringify({ op: Opcode.hello, d: { heartbeat_interval: 41_250 } }))
                            .then((buf) => socket.deliver(buf, true))
                    })
                    return socket
                },
            }),
        )

        try {
            await attached
            expect(submitFn).toBeDefined()

            // 1. Happy path: submit does not resolve or log gateway.commandSent until compression hands the frame to socket.send
            let okSentCount = 0
            const firstPaused = new Promise<void>((resolve) => {
                onCompressPaused = resolve
            })
            pauseNextCompress = true
            const okFiber = Effect.runFork(
                submitFn!(Opcode.requestGuildCounts, { guild_ids: ["1"], nonce: "ok-after-compress" }, () => {
                    okSentCount++
                }),
            )
            await firstPaused
            await Promise.resolve()
            expect(okFiber.pollUnsafe()).toBeUndefined()
            expect(okSentCount).toBe(0)
            expect(logRecords.filter((record) => record.code === "gateway.commandSent")).toHaveLength(0)

            releasePaused!()
            const okExit = await Effect.runPromiseExit(Fiber.await(okFiber))
            expect(Exit.isSuccess(okExit)).toBe(true)
            expect(okSentCount).toBe(1)
            expect(logRecords.filter((record) => record.code === "gateway.commandSent")).toHaveLength(1)
            await pendingDecode
            expect(decodedCommands.at(-1)).toEqual({
                op: Opcode.requestGuildCounts,
                d: { guild_ids: ["1"], nonce: "ok-after-compress" },
            })

            // 2. Regression: closing the socket mid-compression rejects gateway.send with closed and never emits gateway.commandSent
            let abortedSentCount = 0
            const secondPaused = new Promise<void>((resolve) => {
                onCompressPaused = resolve
            })
            pauseNextCompress = true
            const abortedFiber = Effect.runFork(
                submitFn!(Opcode.requestGuildCounts, { guild_ids: ["2"], nonce: "aborted-mid-compress" }, () => {
                    abortedSentCount++
                }),
            )
            await secondPaused
            await Promise.resolve()
            expect(abortedFiber.pollUnsafe()).toBeUndefined()
            expect(abortedSentCount).toBe(0)
            const sentBeforeClose = socket.sent.length

            socket.close(CloseCode.goingAway)

            const abortedExit = await Effect.runPromiseExit(Fiber.join(abortedFiber))
            expect(Exit.isFailure(abortedExit)).toBe(true)
            if (Exit.isFailure(abortedExit)) expect(Cause.squash(abortedExit.cause)).toBe("closed")
            expect(abortedSentCount).toBe(0)
            expect(socket.sent).toHaveLength(sentBeforeClose)
            expect(logRecords.filter((record) => record.code === "gateway.commandSent")).toHaveLength(1)

            await Effect.runPromiseExit(Fiber.await(sessionFiber))
            await pendingDecode
        } finally {
            await Effect.runPromiseExit(Fiber.interrupt(sessionFiber))
            // allow-silent: Test cleanup drains any pending decode after an earlier assertion failure
            await pendingDecode.catch(() => undefined)
            peer.destroy()
            createSpy.mockRestore()
        }
    })

    test("counts in-flight async zstd sends against the commandPacer rolling budget", async () => {
        const pending: Array<(sent: boolean) => void> = []
        const dispatched: unknown[] = []
        const pacer = commandPacer({
            send: (_op, d, settled) => {
                dispatched.push(d)
                pending.push(settled!)
                return true
            },
            now: () => 1_000,
            logger: undefined,
            shardId: 0,
            budget: 2,
            windowMs: 60_000,
        })
        const runner = Effect.runFork(pacer.run)
        try {
            const f1 = Effect.runFork(pacer.submit(15, "one"))
            const f2 = Effect.runFork(pacer.submit(15, "two"))
            const f3 = Effect.runFork(pacer.submit(15, "three"))
            await Promise.resolve()
            await Promise.resolve()

            // Only 2 frames may be in flight for a budget of 2
            expect(dispatched).toEqual(["one", "two"])
            expect(f1.pollUnsafe()).toBeUndefined()
            expect(f2.pollUnsafe()).toBeUndefined()
            expect(f3.pollUnsafe()).toBeUndefined()

            // Failing one in-flight send frees its slot immediately for the queued third command
            pending.shift()!(false)
            const e1 = await Effect.runPromiseExit(Fiber.join(f1))
            expect(Exit.isFailure(e1)).toBe(true)
            if (Exit.isFailure(e1)) expect(Cause.squash(e1.cause)).toBe("closed")

            await vi.waitFor(() => expect(dispatched).toEqual(["one", "two", "three"]))
            pending.shift()!(true)
            pending.shift()!(true)
            expect(Exit.isSuccess(await Effect.runPromiseExit(Fiber.join(f2)))).toBe(true)
            expect(Exit.isSuccess(await Effect.runPromiseExit(Fiber.join(f3)))).toBe(true)
        } finally {
            pacer.close()
            await Effect.runPromise(Fiber.interrupt(runner))
        }
    })

    test("skips compression and sending without reconnecting when a zstd-stream submit is cancelled while queued behind an earlier frame", async () => {
        const logRecords: LogRecord[] = []
        const logger = loggingConfiguration(
            { level: "debug", sink: (record: LogRecord) => void logRecords.push(record) },
            false,
        )
        if (logger instanceof Error) throw logger

        const peer = makeServerZstdPair()
        const socket = new MockSocket()
        const zstdModule = await import("../../src/internal/gateway/zstd.js")
        const originalCreate = zstdModule.createZstdCodec

        const compressedPayloads: string[] = []
        let destroyCount = 0
        let pauseNextCompress = false
        let onCompressPaused: (() => void) | undefined
        let releasePaused: (() => void) | undefined

        const createSpy = vi.spyOn(zstdModule, "createZstdCodec").mockImplementation((options) => {
            const inner = originalCreate(options)
            return {
                decompress: (chunk) => inner.decompress(chunk),
                compress: (utf8) => {
                    compressedPayloads.push(utf8)
                    if (!pauseNextCompress) return inner.compress(utf8)
                    pauseNextCompress = false
                    return new Promise<Buffer>((resolve, reject) => {
                        releasePaused = () => {
                            releasePaused = undefined
                            void inner.compress(utf8).then(resolve, reject)
                        }
                        onCompressPaused?.()
                    })
                },
                destroy: () => {
                    destroyCount++
                    inner.destroy()
                },
            }
        })

        let submitFn:
            | ((
                  op: number,
                  d: unknown,
                  sent?: () => void,
                  logApplication?: boolean,
              ) => Effect.Effect<void, SubmitFailure>)
            | undefined
        let resolveAttached!: () => void
        const attached = new Promise<void>((resolve) => {
            resolveAttached = resolve
        })

        const decodedCommands: Array<{ op: number; d: unknown }> = []
        let pendingDecode: Promise<void> = Promise.resolve()
        socket.onSend = (wire) => {
            pendingDecode = pendingDecode.then(async () => {
                const plain = await peer.decode(wire as Uint8Array)
                if (plain.byteLength === 0) return
                const parsed = JSON.parse(plain.toString("utf8")) as { op: number; d: unknown }
                decodedCommands.push(parsed)
                if (parsed.op === Opcode.identify) {
                    socket.deliver(
                        await peer.encode(
                            JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "session-zstd-cancel-queue" } }),
                        ),
                        true,
                    )
                }
            })
        }

        const sessionFiber = Effect.runFork(
            runGatewaySession({
                messageDecoder: (raw) => decodeMessage(raw),
                url: gatewayUrl("wss://gateway.fluxer.app", "zstd-stream"),
                token: Redacted.make("test-token"),
                session: { id: undefined, sequence: null },
                timeoutMs: 5_000,
                compress: "zstd-stream",
                observer: {
                    logger,
                    shardId: 0,
                    onMalformedDispatch: "skip",
                    invalidate: () => {},
                },
                application: {
                    attach: (submit) => {
                        submitFn = submit
                        resolveAttached()
                    },
                    detach: () => {},
                },
                onReady: () => {},
                onLatency: () => {},
                onRecovering: () => {},
                onDispatch: () => {},
                sockets: () => {
                    queueMicrotask(() => {
                        void peer
                            .encode(JSON.stringify({ op: Opcode.hello, d: { heartbeat_interval: 41_250 } }))
                            .then((buf) => socket.deliver(buf, true))
                    })
                    return socket
                },
            }),
        )

        try {
            await attached
            expect(submitFn).toBeDefined()

            let frame1Sent = 0
            let frame2Sent = 0
            let frame3Sent = 0

            const firstPaused = new Promise<void>((resolve) => {
                onCompressPaused = resolve
            })
            pauseNextCompress = true

            // Frame 1 enters zstd.compress and pauses; frame 2 queues behind it in outbound before reaching zstd.compress
            const f1 = Effect.runFork(
                submitFn!(Opcode.requestGuildCounts, { guild_ids: ["1"], nonce: "frame-1" }, () => {
                    frame1Sent++
                }),
            )
            await firstPaused
            const f2 = Effect.runFork(
                submitFn!(Opcode.requestGuildCounts, { guild_ids: ["2"], nonce: "frame-2-cancelled" }, () => {
                    frame2Sent++
                }),
            )
            await Promise.resolve()
            await Promise.resolve()

            // Cancel frame 2 while frame 1 is still compressing
            await Effect.runPromise(Fiber.interrupt(f2))

            // Release frame 1: frame 1 succeeds, frame 2 never touches zstd.compress or socket.send, and no reconnect occurs
            releasePaused!()
            expect(Exit.isSuccess(await Effect.runPromiseExit(Fiber.join(f1)))).toBe(true)
            await Promise.resolve()
            await Promise.resolve()
            await pendingDecode

            expect(frame1Sent).toBe(1)
            expect(frame2Sent).toBe(0)
            expect(compressedPayloads.some((payload) => payload.includes("frame-2-cancelled"))).toBe(false)
            expect(logRecords.filter((record) => record.code === "gateway.commandSent")).toHaveLength(1)
            expect(destroyCount).toBe(0)
            expect(sessionFiber.pollUnsafe()).toBeUndefined()

            // A subsequent frame still compresses and decodes cleanly on the intact persistent stream
            await Effect.runPromise(
                submitFn!(Opcode.requestGuildCounts, { guild_ids: ["3"], nonce: "frame-3-after-cancel" }, () => {
                    frame3Sent++
                }),
            )
            await pendingDecode
            expect(frame3Sent).toBe(1)
            expect(logRecords.filter((record) => record.code === "gateway.commandSent")).toHaveLength(2)
            expect(decodedCommands.filter((cmd) => cmd.op === Opcode.requestGuildCounts)).toEqual([
                { op: Opcode.requestGuildCounts, d: { guild_ids: ["1"], nonce: "frame-1" } },
                { op: Opcode.requestGuildCounts, d: { guild_ids: ["3"], nonce: "frame-3-after-cancel" } },
            ])

            socket.close(CloseCode.goingAway)
            await Effect.runPromiseExit(Fiber.await(sessionFiber))
        } finally {
            await Effect.runPromiseExit(Fiber.interrupt(sessionFiber))
            // allow-silent: Test cleanup drains any pending decode after an earlier assertion failure
            await pendingDecode.catch(() => undefined)
            peer.destroy()
            createSpy.mockRestore()
        }
    })

    test("never sends a zstd-stream frame cancelled mid-compression and destroys the codec to trigger a retryable reconnect", async () => {
        const logRecords: LogRecord[] = []
        const logger = loggingConfiguration(
            { level: "debug", sink: (record: LogRecord) => void logRecords.push(record) },
            false,
        )
        if (logger instanceof Error) throw logger

        const peer = makeServerZstdPair()
        const socket = new MockSocket()
        const zstdModule = await import("../../src/internal/gateway/zstd.js")
        const originalCreate = zstdModule.createZstdCodec

        let destroyCount = 0
        let pauseNextCompress = false
        let onCompressPaused: (() => void) | undefined
        let releasePaused: (() => void) | undefined

        const createSpy = vi.spyOn(zstdModule, "createZstdCodec").mockImplementation((options) => {
            const inner = originalCreate(options)
            return {
                decompress: (chunk) => inner.decompress(chunk),
                compress: (utf8) => {
                    if (!pauseNextCompress) return inner.compress(utf8)
                    pauseNextCompress = false
                    // Run compression into the persistent stream before pausing so bytes have already entered the compressor
                    return inner.compress(utf8).then(
                        (compressed) =>
                            new Promise<Buffer>((resolve) => {
                                releasePaused = () => {
                                    releasePaused = undefined
                                    resolve(compressed)
                                }
                                onCompressPaused?.()
                            }),
                    )
                },
                destroy: () => {
                    destroyCount++
                    inner.destroy()
                },
            }
        })

        let submitFn:
            | ((
                  op: number,
                  d: unknown,
                  sent?: () => void,
                  logApplication?: boolean,
              ) => Effect.Effect<void, SubmitFailure>)
            | undefined
        let resolveAttached!: () => void
        const attached = new Promise<void>((resolve) => {
            resolveAttached = resolve
        })

        let pendingDecode: Promise<void> = Promise.resolve()
        socket.onSend = (wire) => {
            pendingDecode = pendingDecode.then(async () => {
                const plain = await peer.decode(wire as Uint8Array)
                if (plain.byteLength === 0) return
                const parsed = JSON.parse(plain.toString("utf8")) as { op: number; d: unknown }
                if (parsed.op === Opcode.identify) {
                    socket.deliver(
                        await peer.encode(
                            JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "session-zstd-cancel-mid" } }),
                        ),
                        true,
                    )
                }
            })
        }

        const session: Session = { id: undefined, sequence: null }
        const sessionFiber = Effect.runFork(
            runGatewaySession({
                messageDecoder: (raw) => decodeMessage(raw),
                url: gatewayUrl("wss://gateway.fluxer.app", "zstd-stream"),
                token: Redacted.make("test-token"),
                session,
                timeoutMs: 5_000,
                compress: "zstd-stream",
                observer: {
                    logger,
                    shardId: 0,
                    onMalformedDispatch: "skip",
                    invalidate: () => {},
                },
                application: {
                    attach: (submit) => {
                        submitFn = submit
                        resolveAttached()
                    },
                    detach: () => {},
                },
                onReady: () => {},
                onLatency: () => {},
                onRecovering: () => {},
                onDispatch: () => {},
                sockets: () => {
                    queueMicrotask(() => {
                        void peer
                            .encode(JSON.stringify({ op: Opcode.hello, d: { heartbeat_interval: 41_250 } }))
                            .then((buf) => socket.deliver(buf, true))
                    })
                    return socket
                },
            }),
        )

        try {
            await attached
            expect(submitFn).toBeDefined()
            const sentBefore = socket.sent.length

            let sentCallbackCount = 0
            const paused = new Promise<void>((resolve) => {
                onCompressPaused = resolve
            })
            pauseNextCompress = true
            const cancelledFiber = Effect.runFork(
                submitFn!(Opcode.requestGuildCounts, { guild_ids: ["9"], nonce: "cancelled-mid-compress" }, () => {
                    sentCallbackCount++
                }),
            )
            await paused

            // Cancel while zstd.compress is in flight, then let compression finish
            await Effect.runPromise(Fiber.interrupt(cancelledFiber))
            releasePaused!()

            const sessionExit = await Effect.runPromise(Fiber.await(sessionFiber))
            expect(sentCallbackCount).toBe(0)
            expect(socket.sent).toHaveLength(sentBefore)
            expect(logRecords.filter((record) => record.code === "gateway.commandSent")).toHaveLength(0)
            expect(destroyCount).toBeGreaterThanOrEqual(1)
            expect(Exit.isFailure(sessionExit)).toBe(true)
            if (Exit.isFailure(sessionExit)) {
                const failure = sessionExit.cause.reasons[0]
                expect(failure?._tag).toBe("Fail")
                if (failure?._tag === "Fail") {
                    const attempt = failure.error as AttemptFailure
                    expect(attempt.retry).toBe(true)
                    expect(attempt.resetSession).toBe(false)
                    expect(attempt.end).toBe("sendFailed")
                    expect(attempt.failure).toMatchObject({
                        _tag: "ConnectionError",
                        phase: "gateway",
                        reason: "closed",
                    })
                }
            }
        } finally {
            await Effect.runPromiseExit(Fiber.interrupt(sessionFiber))
            // allow-silent: Test cleanup drains any pending decode after an earlier assertion failure
            await pendingDecode.catch(() => undefined)
            peer.destroy()
            createSpy.mockRestore()
        }
    })

    test("treats QueuedCommand.cancel() after dispatch while zstd.compress is in flight as a no-op without destroying zstd or failing", async () => {
        const peer = makeServerZstdPair()
        const socket = new MockSocket()
        const inner = createZstdCodec({ maxDecompressedBytes: 64_000, maxOutboundBytes: 65_536 })

        let destroyCount = 0
        let pauseNextCompress = false
        let onCompressPaused: (() => void) | undefined
        let releasePaused: (() => void) | undefined
        const zstd = {
            decompress: (chunk: Uint8Array) => inner.decompress(chunk),
            compress: (utf8: string) => {
                if (!pauseNextCompress) return inner.compress(utf8)
                pauseNextCompress = false
                return inner.compress(utf8).then(
                    (compressed) =>
                        new Promise<Buffer>((resolve) => {
                            releasePaused = () => {
                                releasePaused = undefined
                                resolve(compressed)
                            }
                            onCompressPaused?.()
                        }),
                )
            },
            destroy: () => {
                destroyCount++
                inner.destroy()
            },
        }

        const failed = vi.fn()
        const sender = commandSender({
            socket,
            logger: undefined,
            shardId: 0,
            stopping: () => false,
            failed,
            zstd,
        })
        const pacer = commandPacer({
            send: sender,
            now: () => 1_000,
            logger: undefined,
            shardId: 0,
            budget: 10,
            windowMs: 60_000,
        })

        try {
            const firstSettledValues: boolean[] = []
            let resolveFirstSettled!: () => void
            const firstSettled = new Promise<void>((resolve) => {
                resolveFirstSettled = resolve
            })
            const firstPaused = new Promise<void>((resolve) => {
                onCompressPaused = resolve
            })
            pauseNextCompress = true

            const payload1 = { subscriptions: { "100": { members: ["1"] } } }
            const handle = pacer.send(Opcode.memberSubscriptions, payload1, (sent) => {
                firstSettledValues.push(sent)
                resolveFirstSettled()
            })
            expect(handle).toBeDefined()
            expect(typeof handle).toBe("object")

            await firstPaused
            // Calling QueuedCommand.cancel() after dispatch while zstd.compress is in flight must be a complete no-op
            if (handle && typeof handle === "object") handle.cancel()

            releasePaused!()
            await firstSettled

            expect(firstSettledValues).toEqual([true])
            expect(destroyCount).toBe(0)
            expect(failed).not.toHaveBeenCalled()
            expect(socket.sent).toHaveLength(1)
            expect(JSON.parse((await peer.decode(socket.sent[0] as Uint8Array)).toString("utf8"))).toEqual({
                op: Opcode.memberSubscriptions,
                d: payload1,
            })

            // A follow-up frame still compresses and decodes cleanly on the intact persistent zstd stream
            const secondSettledValues: boolean[] = []
            let resolveSecondSettled!: () => void
            const secondSettled = new Promise<void>((resolve) => {
                resolveSecondSettled = resolve
            })
            const payload2 = { subscriptions: { "100": { members: ["2"] } } }
            pacer.send(Opcode.memberSubscriptions, payload2, (sent) => {
                secondSettledValues.push(sent)
                resolveSecondSettled()
            })
            await secondSettled

            expect(secondSettledValues).toEqual([true])
            expect(destroyCount).toBe(0)
            expect(failed).not.toHaveBeenCalled()
            expect(socket.sent).toHaveLength(2)
            expect(JSON.parse((await peer.decode(socket.sent[1] as Uint8Array)).toString("utf8"))).toEqual({
                op: Opcode.memberSubscriptions,
                d: payload2,
            })
        } finally {
            pacer.close()
            inner.destroy()
            peer.destroy()
        }
    })

    test("PresenceOwner preserves a newer queued memberPending handle when an earlier in-flight zstd-stream frame settles", async () => {
        const peer = makeServerZstdPair()
        const socket = new MockSocket()
        const inner = createZstdCodec({ maxDecompressedBytes: 64_000, maxOutboundBytes: 65_536 })

        let destroyCount = 0
        let pauseNextCompress = false
        let onCompressPaused: (() => void) | undefined
        let releasePaused: (() => void) | undefined
        const zstd = {
            decompress: (chunk: Uint8Array) => inner.decompress(chunk),
            compress: (utf8: string) => {
                if (!pauseNextCompress) return inner.compress(utf8)
                pauseNextCompress = false
                return inner.compress(utf8).then(
                    (compressed) =>
                        new Promise<Buffer>((resolve) => {
                            releasePaused = () => {
                                releasePaused = undefined
                                resolve(compressed)
                            }
                            onCompressPaused?.()
                        }),
                )
            },
            destroy: () => {
                destroyCount++
                inner.destroy()
            },
        }

        const failed = vi.fn()
        let now = 1_000
        const timers = new Set<() => void>()
        const flushTimers = () => {
            for (const callback of [...timers]) {
                timers.delete(callback)
                callback()
            }
        }
        const sender = commandSender({
            socket,
            logger: undefined,
            shardId: 0,
            stopping: () => false,
            failed,
            zstd,
        })
        const pacer = commandPacer({
            send: sender,
            now: () => now,
            logger: undefined,
            shardId: 0,
            budget: 1,
            windowMs: 60_000,
        })
        const owner = new PresenceOwner({
            now: () => now,
            set: (callback) => {
                timers.add(callback)
                return callback
            },
            clear: (handle) => {
                timers.delete(handle as () => void)
            },
        })
        owner.attach(
            (update, settled) => pacer.send(Opcode.presenceUpdate, update, settled),
            (subscriptions, settled) => pacer.send(Opcode.memberSubscriptions, subscriptions, settled),
        )

        let runner: Fiber.Fiber<never> | undefined
        try {
            // 1. Frame 1 dispatches into zstd.compress and pauses
            const firstPaused = new Promise<void>((resolve) => {
                onCompressPaused = resolve
            })
            pauseNextCompress = true
            expect(owner.setMembers("100", ["1"])).toBeUndefined()
            flushTimers()
            await firstPaused

            // 2. Updating guild 100 calls cancel() on in-flight frame 1 (no-op) and queues frame 2 behind budget=1
            expect(owner.setMembers("100", ["2"])).toBeUndefined()
            flushTimers()

            // 3. Frame 1 completes and settles asynchronously; its callback must NOT clear frame 2's memberPending handle
            let frame1SentResolve!: () => void
            const frame1Sent = new Promise<void>((resolve) => {
                frame1SentResolve = resolve
            })
            socket.onSend = () => frame1SentResolve()
            releasePaused!()
            await frame1Sent
            await Promise.resolve()

            // 4. Updating guild 100 again withdraws still-queued frame 2 because memberPending still points at frame 2
            expect(owner.setMembers("100", ["3"])).toBeUndefined()
            flushTimers()

            // 5. Advance past the pacing window and run the pacer; only frame 3 should follow frame 1
            let frame3SentResolve!: () => void
            const frame3Sent = new Promise<void>((resolve) => {
                frame3SentResolve = resolve
            })
            socket.onSend = () => frame3SentResolve()
            now = 62_000
            runner = Effect.runFork(pacer.run)
            await frame3Sent
            await Promise.resolve()

            expect(destroyCount).toBe(0)
            expect(failed).not.toHaveBeenCalled()
            expect(socket.sent).toHaveLength(2)

            const decoded: unknown[] = []
            for (const wire of socket.sent) {
                decoded.push(JSON.parse((await peer.decode(wire as Uint8Array)).toString("utf8")))
            }
            expect(decoded).toEqual([
                { op: Opcode.memberSubscriptions, d: { subscriptions: { "100": { members: ["1"] } } } },
                { op: Opcode.memberSubscriptions, d: { subscriptions: { "100": { members: ["3"] } } } },
            ])
        } finally {
            owner.close()
            pacer.close()
            if (runner) await Effect.runPromiseExit(Fiber.interrupt(runner))
            inner.destroy()
            peer.destroy()
        }
    })
})
