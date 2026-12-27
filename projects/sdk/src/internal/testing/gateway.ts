/**
 * In-memory protocol-v1 gateway for test clients: Fake sockets shaped like ws sockets, the scripted handshake,
 * command interception routes and dispatch delivery.
 * Invariant: Every socket opens without I/O, receives HELLO after the SDK attaches its listeners, gets READY for Identify
 * (with the requested shard pair) and RESUMED for Resume, and has every heartbeat acknowledged. Dispatches carry
 * increasing sequence numbers per shard session. No timers run and closing the gateway closes every socket and fails
 * pending command waits with ClientClosedError.
 * Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import { EventEmitter } from "node:events"
import { ClientClosedError, ConfigurationError } from "#sdk/errors"
import { maxGatewayMessageBytes } from "#sdk/internal/gateway/frames"
import { createZstdCodec, ZstdCodecError, type ZstdCodec } from "#sdk/internal/gateway/zstd"
import type { WebSocketLike, WebSocketOptions } from "#sdk/rest"
import type { GatewayErrorData } from "../../gateway-payloads.js"
import { identifier } from "../decode/primitives.js"
import { CloseCode, maxClientPayloadBytes, Opcode } from "../protocol/gateway.js"
import { SocketState } from "../transport/index.js"
import { guildShardId } from "../sharding.js"
import type { WireUser } from "./fixtures.js"
import type { TestRecordInput } from "./http.js"
import type {
    TestDisconnectOptions,
    TestEmitOptions,
    TestGateway,
    TestGatewayCommand,
    TestGatewayCommandControls,
    TestGatewayCommandHandler,
    TestGatewayCommandMatcher,
    TestGatewayRoute,
    TestWaitOptions,
} from "./types.js"
import { timedWait, waitTimeout } from "./wait.js"

interface ShardSession {
    socket: FakeSocket | undefined
    ready: boolean
    sessionId: string
    sequence: number
    /** Identify filtering belongs to the retained session and survives Resume */
    ignoredEvents: ReadonlySet<string>
}

interface CommandRoute {
    readonly matches: (command: TestGatewayCommand) => boolean
    readonly handler: TestGatewayCommandHandler | undefined
    readonly matched: TestGatewayCommand[]
    /** How many matched commands next already returned */
    taken: number
    /** Pending next calls, oldest first */
    readonly waiters: Set<(command: TestGatewayCommand) => void>
    active: boolean
}

/** A registered gateway command route with the abort signal the native entry point passes to next for interruption */
export interface InternalTestGatewayRoute extends TestGatewayRoute {
    next(options?: TestWaitOptions, signal?: AbortSignal): Promise<TestGatewayCommand>
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true })

function negotiatesZstdStream(url: string): boolean {
    return URL.canParse(url) && new URL(url).searchParams.get("compress") === "zstd-stream"
}

/** A ws-compatible socket whose server side is the test gateway */
class FakeSocket extends EventEmitter {
    readyState: number = SocketState.open
    shardId: number | null = null
    readonly #zstd: ZstdCodec | undefined
    #inbound: Promise<void> = Promise.resolve()
    #outbound: Promise<void> = Promise.resolve()

    constructor(
        private readonly gateway: TestGatewayTransport,
        compress: boolean,
        private readonly onWork: (delta: 1 | -1) => void,
    ) {
        super()
        this.#zstd = compress
            ? createZstdCodec({
                  maxDecompressedBytes: maxClientPayloadBytes,
                  maxOutboundBytes: maxGatewayMessageBytes,
              })
            : undefined
    }

    send(data: string | Uint8Array, callback: (error?: Error) => void) {
        if (this.readyState !== SocketState.open) {
            queueMicrotask(() => callback(new Error("The test gateway socket is not open")))
            return
        }
        queueMicrotask(() => callback())
        if (!this.#zstd) {
            if (typeof data !== "string") {
                this.serverClose(CloseCode.decodeError)
                return
            }
            this.gateway.receive(this, data)
            return
        }
        if (typeof data === "string") {
            this.serverClose(CloseCode.decodeError)
            return
        }
        const zstd = this.#zstd
        const wire = Buffer.from(data)
        this.onWork(1)
        this.#inbound = this.#inbound.then(async () => {
            try {
                if (this.readyState !== SocketState.open) return
                const decompressed = await zstd.decompress(wire)
                if (this.readyState !== SocketState.open) return
                let text: string
                try {
                    text = utf8Decoder.decode(decompressed)
                } catch {
                    // allow-silent: Invalid UTF-8 in a decompressed client command closes with 4002 as Fluxer does
                    this.serverClose(CloseCode.decodeError)
                    return
                }
                this.gateway.receive(this, text)
            } catch (error) {
                if (error instanceof ZstdCodecError && error.reason === "destroyed") return
                // allow-silent: Corrupt or oversized compressed client commands close with 4002 as Fluxer does
                this.serverClose(CloseCode.decodeError)
            } finally {
                this.onWork(-1)
            }
        })
    }

    close(code: number) {
        this.#close(code)
    }

    terminate() {
        this.#close(CloseCode.abnormal)
    }

    /** Deliver a frame, synchronously on uncompressed sockets and in FIFO compressed order on zstd-stream sockets */
    deliver(frame: unknown) {
        if (this.readyState !== SocketState.open) return
        const json = JSON.stringify(frame)
        if (!this.#zstd) {
            this.emit("message", Buffer.from(json), false)
            return
        }
        const zstd = this.#zstd
        this.onWork(1)
        this.#outbound = this.#outbound.then(async () => {
            try {
                if (this.readyState !== SocketState.open) return
                const compressed = await zstd.compress(json)
                if (this.readyState !== SocketState.open) return
                this.emit("message", compressed, true)
            } catch (error) {
                if (error instanceof ZstdCodecError && error.reason === "destroyed") return
                // allow-silent: Server-side compression failures end the fake socket rather than leaking an unhandled rejection
                this.serverClose(CloseCode.unknownError)
            } finally {
                this.onWork(-1)
            }
        })
    }

    /** Close from either side. The close event follows in a microtask, exactly once */
    #close(code: number) {
        if (this.readyState === SocketState.closing || this.readyState === SocketState.closed) return
        this.readyState = SocketState.closing
        this.#zstd?.destroy()
        this.gateway.detach(this)
        queueMicrotask(() => {
            this.readyState = SocketState.closed
            this.emit("close", code, Buffer.alloc(0))
        })
    }

    /** End the connection from the server side */
    serverClose(code: number) {
        this.#close(code)
    }
}

/** Redact the token in Identify and Resume data before recording */
function recordedData(op: number, d: unknown): unknown {
    if ((op !== Opcode.identify && op !== Opcode.resume) || typeof d !== "object" || d === null) return d
    return { ...d, token: "[redacted]" }
}

/**
 * Fluxer exempts direct, here and everyone mentions from ignored MESSAGE_CREATE dispatches. Role-only mentions,
 * own messages and DMs are not exempt in a production session. Pinned to session_dispatch:ignored_event_must_dispatch
 * and session_passive:is_user_mentioned at fluxerapp/fluxer commit 841fb7af4174fc8fc025307776e87e7dba51a669
 */
function mentionedMessage(type: string, payload: unknown, userId: string): boolean {
    if (type !== "MESSAGE_CREATE" || typeof payload !== "object" || payload === null) return false
    const message = payload as { mention_everyone?: unknown; mention_here?: unknown; mentions?: unknown }
    return (
        message.mention_everyone === true ||
        message.mention_here === true ||
        (Array.isArray(message.mentions) &&
            message.mentions.some(
                (user: unknown) =>
                    typeof user === "object" && user !== null && (user as { id?: unknown }).id === userId,
            ))
    )
}

/**
 * Dispatches Fluxer sends to the bot's account, so every shard receives a copy when the payload names a community.
 * Pinned to EntranceSoundPlayService.ts:56-60, SoundboardSendService.ts:199-208 and session/dispatch.gleam:160-189 at
 * fluxerapp/fluxer commit 6aa78b49
 */
const accountWideTypes: ReadonlySet<string> = new Set(["ENTRANCE_SOUND_PLAY", "VOICE_CHANNEL_EFFECT_SEND"])

/** Dispatches whose payload names the community in id rather than guild_id, as Fluxer routes them */
const guildPayloadTypes: ReadonlySet<string> = new Set(["GUILD_CREATE", "GUILD_UPDATE", "GUILD_DELETE", "GUILD_SYNC"])

/**
 * The shard Fluxer delivers a dispatch to: The community's shard for a payload with a guild_id, or for a guild create,
 * update, delete or sync payload with an id, and shard 0, which receives direct-message traffic, for anything else.
 * Pinned to session_dispatch at fluxerapp/fluxer commit 5f3fc0b1, which reads id as the community for those four events
 */
function routedShard(type: string, payload: unknown, totalShards: number): number {
    const fields =
        typeof payload === "object" && payload !== null ? (payload as { guild_id?: unknown; id?: unknown }) : {}
    const guildId = fields.guild_id ?? (guildPayloadTypes.has(type) ? fields.id : undefined)
    return typeof guildId === "string" && /^[0-9]+$/.test(guildId) ? guildShardId(guildId, totalShards) : 0
}

/** Whether a payload carries a community in guild_id */
function namesGuild(payload: unknown): boolean {
    return typeof payload === "object" && payload !== null && identifier((payload as { guild_id?: unknown }).guild_id)
}

function compileCommandMatcher(matcher: TestGatewayCommandMatcher): (command: TestGatewayCommand) => boolean {
    if (typeof matcher === "number") {
        if (!Number.isSafeInteger(matcher) || matcher < 0)
            throw new ConfigurationError(
                "configuration",
                "Test gateway command opcode matchers must be non-negative integers",
            )
        return (command) => command.op === matcher
    }
    if (typeof matcher === "function") return (command) => (matcher(command) as unknown) === true
    throw new ConfigurationError(
        "configuration",
        "Test gateway command matchers must be a gateway opcode number or a predicate function",
    )
}

function withDefaultShard(
    options: TestEmitOptions | undefined,
    defaultShard: number | null,
): TestEmitOptions | undefined {
    if (options !== undefined && (typeof options !== "object" || options === null)) return options
    if (options?.shardId !== undefined || defaultShard === null) return options
    return { ...options, shardId: defaultShard }
}

/** The scripted gateway transport shared by one test client's shards */
export class TestGatewayTransport implements TestGateway {
    readonly #sockets = new Set<FakeSocket>()
    readonly #shards = new Map<number, ShardSession>()
    readonly #commands: TestGatewayCommand[] = []
    readonly #routes: CommandRoute[] = []
    /** Pending next calls of every command route, failed with ClientClosedError when the transport closes */
    readonly #waits = new Set<(error: unknown) => void>()
    #totalShards = 1
    #sessions = 0
    #inFlight = 0
    #closed = false

    constructor(
        private readonly settings: {
            readonly user: WireUser
            readonly heartbeatIntervalMs: number
            readonly record?: (record: TestRecordInput) => void
        },
    ) {}

    /** Pending zstd frame operations and command handlers queued or awaiting an async promise */
    get inFlight() {
        return this.#inFlight
    }

    /** The socket factory passed to the client's transport option */
    readonly webSocket = (url: string, _options: WebSocketOptions): WebSocketLike => {
        const socket = new FakeSocket(this, !this.#closed && negotiatesZstdStream(url), (delta) => {
            this.#inFlight += delta
        })
        if (this.#closed) {
            // A socket requested after cleanup closes like a refused connection instead of reaching any network
            socket.serverClose(CloseCode.abnormal)
            return socket
        }
        this.#sockets.add(socket)
        queueMicrotask(() =>
            socket.deliver({ op: Opcode.hello, d: { heartbeat_interval: this.settings.heartbeatIntervalMs } }),
        )
        return socket
    }

    /** Register a route matching client gateway commands by opcode or predicate */
    onCommand(matcher: TestGatewayCommandMatcher, handler?: TestGatewayCommandHandler): InternalTestGatewayRoute {
        const matches = compileCommandMatcher(matcher)
        if (handler !== undefined && typeof handler !== "function")
            throw new ConfigurationError("configuration", "Test gateway command handler must be a function")
        const route: CommandRoute = { matches, handler, matched: [], taken: 0, waiters: new Set(), active: true }
        this.#routes.push(route)
        return Object.freeze({
            commands: () => Object.freeze([...route.matched]),
            next: (options?: TestWaitOptions, signal?: AbortSignal) => {
                const timeoutMs = waitTimeout(options)
                if (route.taken < route.matched.length) return Promise.resolve(route.matched[route.taken++]!)
                if (this.#closed) return Promise.reject(new ClientClosedError())
                return timedWait<TestGatewayCommand>("next", timeoutMs, signal, (settle) => {
                    const deliver = (command: TestGatewayCommand) => settle({ value: command })
                    const fail = (error: unknown) => settle({ error })
                    route.waiters.add(deliver)
                    this.#waits.add(fail)
                    return () => {
                        route.waiters.delete(deliver)
                        this.#waits.delete(fail)
                    }
                })
            },
            remove: () => {
                route.active = false
            },
        })
    }

    /** Check for activity without copying the entire command history on each event loop turn */
    get commandCount() {
        return this.#commands.length
    }

    /** Commands received so far, in order */
    commands(): readonly TestGatewayCommand[] {
        return Object.freeze([...this.#commands])
    }

    /** Handle one command a client socket sent */
    receive(socket: FakeSocket, data: string) {
        let frame: { op?: unknown; d?: unknown }
        try {
            frame = JSON.parse(data) as { op?: unknown; d?: unknown }
        } catch {
            // allow-silent: A non-JSON command is an SDK defect the real gateway would answer with close code 4002
            socket.serverClose(CloseCode.decodeError)
            return
        }
        const op = typeof frame.op === "number" ? frame.op : -1
        if (op === Opcode.identify) this.#identify(socket, frame.d)
        else if (op === Opcode.resume) this.#resume(socket, frame.d)
        const recorded: TestGatewayCommand = Object.freeze({
            shardId: socket.shardId,
            op,
            d: recordedData(op, frame.d),
        })
        this.#commands.push(recorded)
        if (op === Opcode.heartbeat) queueMicrotask(() => socket.deliver({ op: Opcode.heartbeatAck }))
        this.#dispatchCommandRoutes(recorded)
    }

    #dispatchCommandRoutes(recorded: TestGatewayCommand) {
        let route: CommandRoute | undefined
        try {
            route = this.#routes.findLast((candidate) => candidate.active && candidate.matches(recorded))
        } catch (error) {
            this.#recordFailure(error, recorded, `A test gateway command matcher failed on opcode ${recorded.op}`)
            return
        }
        if (!route) return
        route.matched.push(recorded)
        const waiter = route.waiters.values().next().value
        if (waiter) {
            route.taken++
            waiter(recorded)
        }
        const { handler } = route
        if (!handler) return
        const controls: TestGatewayCommandControls = Object.freeze({
            emit: (type: string, payload: unknown, options?: TestEmitOptions) =>
                this.emit(type, payload, withDefaultShard(options, recorded.shardId)),
            emitGatewayError: (data: GatewayErrorData, options?: TestEmitOptions) =>
                this.emitGatewayError(data, withDefaultShard(options, recorded.shardId)),
        })
        this.#inFlight++
        queueMicrotask(() => {
            let outcome: void | Promise<void>
            try {
                outcome = handler(recorded, controls)
            } catch (error) {
                this.#inFlight--
                this.#recordFailure(
                    error,
                    recorded,
                    `The test gateway command handler for opcode ${recorded.op} failed`,
                )
                return
            }
            if (outcome !== undefined && typeof (outcome as PromiseLike<unknown>).then === "function") {
                void Promise.resolve(outcome).then(
                    () => {
                        this.#inFlight--
                    },
                    (error: unknown) => {
                        this.#inFlight--
                        this.#recordFailure(
                            error,
                            recorded,
                            `The test gateway command handler for opcode ${recorded.op} failed`,
                        )
                    },
                )
            } else {
                this.#inFlight--
            }
        })
    }

    #recordFailure(error: unknown, command: TestGatewayCommand, message: string) {
        this.settings.record?.({
            level: "error",
            category: "gateway",
            code: "testing.commandHandlerFailed",
            message,
            fields: { op: command.op, ...(command.shardId === null ? {} : { shardId: command.shardId }) },
            error,
        })
    }

    #identify(socket: FakeSocket, d: unknown) {
        const shard = (d as { shard?: unknown } | null)?.shard
        const pair =
            Array.isArray(shard) && shard.length === 2 && shard.every((value) => Number.isSafeInteger(value))
                ? (shard as [number, number])
                : undefined
        const shardId = pair?.[0] ?? 0
        this.#totalShards = pair?.[1] ?? 1
        socket.shardId = shardId
        const session: ShardSession = {
            socket,
            ready: false,
            sessionId: `fixture-session-${shardId}-${++this.#sessions}`,
            sequence: 1,
            ignoredEvents: new Set((d as { ignored_events?: readonly string[] } | null)?.ignored_events ?? []),
        }
        this.#shards.set(shardId, session)
        queueMicrotask(() => {
            if (session.socket !== socket) return
            // Ready first: The client can finish connecting and emit synchronously inside this delivery
            session.ready = true
            socket.deliver({
                op: Opcode.dispatch,
                s: 1,
                t: "READY",
                d: {
                    session_id: session.sessionId,
                    version: 1,
                    user: this.settings.user,
                    stage_channels: true,
                    stage_channels_everyone: true,
                    // No guilds list: Tests add communities later, so the connected record reports no count and no invite warning
                    private_channels: [],
                    presences: [],
                    users: [],
                    ...(pair ? { shard: pair } : {}),
                },
            })
        })
    }

    #resume(socket: FakeSocket, d: unknown) {
        const sessionId = (d as { session_id?: unknown } | null)?.session_id
        const entry = [...this.#shards].find(([, session]) => session.sessionId === sessionId)
        if (!entry) {
            queueMicrotask(() => socket.deliver({ op: Opcode.invalidSession, d: false }))
            return
        }
        const [shardId, session] = entry
        socket.shardId = shardId
        session.socket = socket
        session.ready = false
        queueMicrotask(() => {
            if (session.socket !== socket) return
            session.ready = true
            socket.deliver({ op: Opcode.dispatch, s: ++session.sequence, t: "RESUMED", d: {} })
        })
    }

    /** Forget a closing socket */
    detach(socket: FakeSocket) {
        this.#sockets.delete(socket)
        for (const session of this.#shards.values())
            if (session.socket === socket) {
                session.socket = undefined
                session.ready = false
            }
    }

    #connected(shardId: number, operation: string): ShardSession & { socket: FakeSocket } {
        if (this.#closed) throw new ClientClosedError()
        const session = this.#shards.get(shardId)
        if (!session?.ready || session.socket?.readyState !== SocketState.open)
            throw new ConfigurationError(
                "shardIds",
                `Test gateway shard ${shardId} is not connected, so ${operation} cannot deliver to it`,
                {
                    hint: "Await ready() before emitting, and pass a shardId this client owns",
                },
            )
        return session as ShardSession & { socket: FakeSocket }
    }

    /** Connected ready shards and their active session IDs, used by syncGateway to seed GUILD_CREATE once per session */
    connectedSessions(): readonly {
        readonly shardId: number
        readonly sessionId: string
        readonly totalShards: number
    }[] {
        const active: { readonly shardId: number; readonly sessionId: string; readonly totalShards: number }[] = []
        for (const [shardId, session] of this.#shards) {
            if (session.ready && session.socket?.readyState === SocketState.open)
                active.push({ shardId, sessionId: session.sessionId, totalShards: this.#totalShards })
        }
        return active
    }

    /**
     * Deliver one dispatch to its shard with the next sequence number. A dispatch Fluxer sends to the account reaches every
     * connected shard when it names a community, unless the options name one shard
     */
    emit(type: unknown, payload: unknown, options: TestEmitOptions | undefined) {
        this.#deliverDispatch(type, payload, options, { skipIgnored: false, ignoreDisconnected: false })
    }

    /**
     * Deliver one dispatch when the target shard session does not suppress it.
     * When ignoreDisconnected is true, returns false silently if the transport is closed or the target shard is not
     * ready yet. Otherwise throws ClientClosedError or ConfigurationError as emit does. Returns true when delivered
     */
    emitIfSubscribed(
        type: unknown,
        payload: unknown,
        options?: TestEmitOptions & { readonly ignoreDisconnected?: boolean },
    ): boolean {
        return this.#deliverDispatch(type, payload, options, {
            skipIgnored: true,
            ignoreDisconnected: options?.ignoreDisconnected === true,
        })
    }

    #deliverDispatch(
        type: unknown,
        payload: unknown,
        options: TestEmitOptions | undefined,
        policy: { readonly skipIgnored: boolean; readonly ignoreDisconnected: boolean },
    ): boolean {
        if (typeof type !== "string" || !/^[A-Z0-9_]+$/.test(type))
            throw new ConfigurationError(
                "event",
                "Emitted dispatch types must be upper-case Fluxer dispatch names, such as MESSAGE_CREATE",
            )
        if (type === "READY" || type === "RESUMED")
            throw new ConfigurationError("event", `The test gateway sends ${type} itself during the handshake`, {
                hint: "Await ready() to connect, or use disconnect() to exercise a resume",
            })
        if (options !== undefined && (typeof options !== "object" || options === null))
            throw new ConfigurationError("event", "Emit options must be an object")
        const requested = options?.shardId
        if (requested !== undefined && (!Number.isSafeInteger(requested) || requested < 0))
            throw new ConfigurationError("shardIds", "Emit shardId must be a non-negative integer")
        let text: string | undefined
        try {
            text = JSON.stringify(payload)
        } catch (cause) {
            throw new ConfigurationError("event", "Emitted payloads must be JSON-serializable wire data", { cause })
        }
        const body = text === undefined ? {} : { d: payload }
        const routed = requested ?? routedShard(type, payload, this.#totalShards)
        const copies =
            requested === undefined && accountWideTypes.has(type) && namesGuild(payload)
                ? this.connectedSessions().map((session) => session.shardId)
                : []
        // Without a connected shard, the community's own shard answers as for any other dispatch
        if (copies.length === 0) return this.#deliverTo(routed, type, payload, body, policy)
        const quiet = { ...policy, skipIgnored: true }
        const delivered = copies.filter((shardId) => this.#deliverTo(shardId, type, payload, body, quiet))
        // Suppressed on every shard, the dispatch fails or is skipped like any other
        return delivered.length > 0 || this.#deliverTo(copies[0]!, type, payload, body, policy)
    }

    #deliverTo(
        shardId: number,
        type: string,
        payload: unknown,
        body: { readonly d?: unknown },
        policy: { readonly skipIgnored: boolean; readonly ignoreDisconnected: boolean },
    ): boolean {
        let session: ShardSession & { socket: FakeSocket }
        if (policy.ignoreDisconnected) {
            if (this.#closed) return false
            const candidate = this.#shards.get(shardId)
            if (!candidate?.ready || candidate.socket?.readyState !== SocketState.open) return false
            session = candidate as ShardSession & { socket: FakeSocket }
        } else {
            session = this.#connected(shardId, `emit(${JSON.stringify(type)})`)
        }
        // Generated reaction batches use ADD alone. Poll batches check both their own and the single vote name
        // (session_dispatch:flush_reaction_buffer and session_dispatch_voice:dispatch_reaction_add_many at the pinned commit)
        const filteredType =
            type === "MESSAGE_REACTION_ADD_MANY" ||
            type === "MESSAGE_POLL_VOTE_ADD_MANY" ||
            type === "MESSAGE_POLL_VOTE_REMOVE_MANY"
                ? type.slice(0, -5)
                : type
        if (
            (session.ignoredEvents.has(filteredType) ||
                (type.startsWith("MESSAGE_POLL_") && session.ignoredEvents.has(type))) &&
            !mentionedMessage(type, payload, this.settings.user.id)
        ) {
            if (policy.skipIgnored) return false
            throw new ConfigurationError("event", `Fluxer would not send ${type} to this test gateway session`, {
                hint: `Register the event handler before ready() when gateway.ignoredEvents is "auto", or remove ${filteredType} from the explicit gateway.ignoredEvents list (use [] to disable suppression). Create a new test client to apply these changes, since Resume keeps the session's filtering`,
            })
        }
        session.sequence += 1
        session.socket.deliver({ op: Opcode.dispatch, s: session.sequence, t: type, ...body })
        return true
    }

    /** Deliver one opcode 12 Gateway Error frame to a connected shard, shard 0 by default. It has no sequence */
    emitGatewayError(payload: unknown, options: TestEmitOptions | undefined) {
        if (options !== undefined && (typeof options !== "object" || options === null))
            throw new ConfigurationError("event", "Emit options must be an object")
        const requested = options?.shardId
        if (requested !== undefined && (!Number.isSafeInteger(requested) || requested < 0))
            throw new ConfigurationError("shardIds", "Emit shardId must be a non-negative integer")
        let text: string | undefined
        try {
            text = JSON.stringify(payload)
        } catch (cause) {
            throw new ConfigurationError("event", "Gateway Error data must be JSON-serializable wire data", { cause })
        }
        const session = this.#connected(requested ?? 0, "emitGatewayError")
        session.socket.deliver({ op: Opcode.gatewayError, ...(text === undefined ? {} : { d: payload }) })
    }

    /** Close one shard's current connection from the server side with a close code */
    disconnect(options: TestDisconnectOptions | undefined) {
        if (options !== undefined && (typeof options !== "object" || options === null))
            throw new ConfigurationError("connection", "Disconnect options must be an object")
        const shardId = options?.shardId ?? 0
        const code = options?.code ?? CloseCode.unknownError
        if (!Number.isSafeInteger(shardId) || shardId < 0)
            throw new ConfigurationError("shardIds", "Disconnect shardId must be a non-negative integer")
        if (!Number.isSafeInteger(code) || code < 1000 || code > 4999)
            throw new ConfigurationError(
                "connection",
                "Disconnect code must be a WebSocket close code from 1000 through 4999",
            )
        const endSession = options?.endSession
        if (endSession !== undefined && typeof endSession !== "boolean")
            throw new ConfigurationError("connection", "Disconnect endSession must be a boolean")
        const { socket } = this.#connected(shardId, "disconnect")
        // A forgotten session makes the client's Resume get Invalid Session, so it identifies a new session
        if (endSession === true) this.#shards.delete(shardId)
        socket.serverClose(code)
    }

    /** Close every remaining socket, fail pending command waits and refuse later connections. Returns how many sockets were still open */
    close(): number {
        this.#closed = true
        for (const fail of this.#waits) fail(new ClientClosedError())
        const open = [...this.#sockets]
        for (const socket of open) socket.serverClose(CloseCode.goingAway)
        return open.length
    }
}
