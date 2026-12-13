import { EventEmitter } from "node:events"
import { setImmediate as turn } from "node:timers/promises"
import { Effect, Exit, Scope } from "effect"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import { createFixtures } from "../../src/testing.js"
import type { CacheSnapshot, MessageCore, SessionSnapshot, WebSocketLike } from "../../src/index.js"
import { Opcode } from "../../src/internal/protocol/gateway.js"
import { defaultApi, describeBothApis, nativeApi, setup, type FixtureClientOptions } from "../support/both-apis.js"
import { hostTurnsUntil } from "../support/client-clock.js"
import { hostedDiscoveryDocument } from "../support/hosted-discovery.js"
import { captureLogs } from "../support/log-capture.js"
import { settle } from "../support/settle.js"

const gatewayUrl = "wss://gateway.fluxer.com/?v=1&encoding=json"
afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
})

/** A scripted transport socket with no I/O or host timers */
class ScriptSocket extends EventEmitter implements WebSocketLike {
    readyState = 1
    closeCode: number | undefined
    heartbeat: unknown
    constructor(private readonly command: (socket: ScriptSocket, op: number, data: unknown) => void) {
        super()
        queueMicrotask(() => this.deliver({ op: 10, d: { heartbeat_interval: 60_000 } }))
    }
    send(data: string, callback: (error?: Error) => void) {
        const { op, d } = JSON.parse(data) as { op: number; d: unknown }
        queueMicrotask(() => callback())
        if (op === Opcode.heartbeat) {
            this.heartbeat = d
            queueMicrotask(() => this.deliver({ op: Opcode.heartbeatAck }))
        } else this.command(this, op, d)
    }
    deliver(frame: unknown) {
        if (this.readyState === 1) this.emit("message", Buffer.from(JSON.stringify(frame)), false)
    }
    close(code: number) {
        if (this.readyState !== 1) return
        this.closeCode = code
        this.readyState = 3
        queueMicrotask(() => this.emit("close", code))
    }
    terminate() {
        this.close(1006)
    }
}

/** Drain SDK fibers and advance only the controlled retry clock, with a bounded number of steps */
async function advanceUntil(predicate: () => boolean) {
    for (let step = 0; step < 20 && !predicate(); step++) {
        await turn()
        await vi.advanceTimersByTimeAsync(1_000)
        await turn()
    }
    expect(predicate()).toBe(true)
}

describeBothApis("restored session replay", (mode) => {
    test("a drain keeps heartbeats, caches and Resume at the last accepted dispatch", async () => {
        const fixtures = createFixtures()
        const logs = captureLogs()
        const accepted = { op: 0, s: 2, t: "MESSAGE_CREATE", d: fixtures.message({ content: "!first" }) }
        const missed = [
            { op: 0, s: 3, t: "MESSAGE_CREATE", d: fixtures.message({ content: "!second" }) },
            { op: 0, s: 4, t: "GUILD_CREATE", d: fixtures.guildCreate() },
            { op: 0, s: 5, t: "MESSAGE_CREATE", d: fixtures.message({ content: "!third" }) },
            // A malformed edit must not evict the earlier cached message until replay
            { op: 0, s: 6, t: "MESSAGE_UPDATE", d: { ...accepted.d, content: 42 } },
        ]
        const stoppedAt = 1_700_000_000_000
        const now = vi.spyOn(Date, "now").mockReturnValue(stoppedAt)
        const saves: SessionSnapshot[] = []
        const snapshots: CacheSnapshot<MessageCore>[] = []
        const sockets: ScriptSocket[] = []
        const resumes: unknown[] = []
        const options: FixtureClientOptions = {
            logging: logs.logging,
            cache: {
                messages: true,
                guilds: true,
                snapshotStore: {
                    store: {
                        load: async () => snapshots.at(-1),
                        save: async (_, snapshot) => {
                            snapshots.push(snapshot)
                        },
                    },
                },
            },
            sharding: {
                totalShards: 1,
                refillCaches: false,
                sessions: {
                    load: async () => saves.at(-1),
                    save: async (_, snapshot) => {
                        saves.push(snapshot)
                    },
                },
            },
            transport: {
                fetch: async () => Response.json(hostedDiscoveryDocument),
                webSocket: () => {
                    const socket = new ScriptSocket((current, op, data) => {
                        if (op === Opcode.identify) {
                            current.deliver({ op: 0, s: 1, t: "READY", d: { session_id: "live", shard: [0, 1] } })
                        } else if (op === Opcode.resume) {
                            const { seq, session_id } = data as { seq: number; session_id: string }
                            resumes.push({ seq, session_id })
                            for (const frame of [accepted, ...missed]) if (frame.s > seq) current.deliver(frame)
                            current.deliver({ op: 0, s: 6, t: "RESUMED", d: {} })
                        }
                    })
                    sockets.push(socket)
                    return socket
                },
            },
        }
        const gate = Promise.withResolvers<void>()
        const handled: string[] = []
        const handle = async (message: MessageCore) => {
            handled.push(message.content)
            await gate.promise
        }
        const start = async () => {
            if (mode === "default") {
                const client = defaultApi(options)
                client.on("messageCreate", handle)
                return client
            }
            const client = await nativeApi(options)
            const scope = Scope.makeUnsafe()
            onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
            await Effect.runPromise(
                client
                    .on("messageCreate", (message) => Effect.promise(() => handle(message)))
                    .pipe(Scope.provide(scope)),
            )
            return client
        }

        const first = await start()
        await settle(first.connect())
        const socket = sockets[0]!
        socket.deliver(accepted)
        await hostTurnsUntil(() => handled.length === 1)
        const receipt = first.lastReceipt
        const stopping = settle(first.shutdown({ drainMs: 10_000 }))
        const joining = settle(first.shutdown())
        try {
            expect(first.diagnostics().events.accepting).toBe(false)
            for (const frame of missed) socket.deliver(frame)
            socket.deliver({ op: Opcode.heartbeat, d: null })
            expect(first.lastReceipt).toBe(receipt)
            expect(socket.heartbeat).toBe(accepted.s)
            expect(saves).toHaveLength(0)
            expect(await settle(first.guilds.get(fixtures.ids.guild))).toBeUndefined()
            expect(first.cache.exportSnapshot().entries.messages?.map((entry) => entry.value.content)).toEqual([
                "!first",
            ])
        } finally {
            gate.resolve()
            await Promise.all([stopping, joining])
        }
        expect(handled).toEqual(["!first"])
        expect(socket.closeCode).toBe(4000)
        expect(socket.eventNames()).toEqual([])
        expect(first.diagnostics().counters.eventsDropped.closed).toBe(2)
        expect(logs.withCode("events.refused")).toEqual([
            expect.objectContaining({ level: "info", fields: { refused: 2 } }),
        ])
        expect(saves).toEqual([expect.objectContaining({ sessionId: "live", sequence: 2 })])
        expect(snapshots).toHaveLength(1)
        expect(snapshots[0]!.shardSessions).toEqual({ 0: { id: "live", sequence: 2 } })
        expect(snapshots[0]!.entries.messages?.map((entry) => entry.value.content)).toEqual(["!first"])

        const second = await start()
        await settle(second.connect())
        expect(resumes).toEqual([{ session_id: "live", seq: 2 }])
        expect(saves.at(-1)?.sessionId).toBe("")
        await hostTurnsUntil(() => handled.length === 3)
        expect(handled).toEqual(["!first", "!second", "!third"])
        expect(await settle(second.guilds.get(fixtures.ids.guild))).toBeDefined()
        expect(
            await settle(second.messages.get({ channelId: accepted.d.channel_id, id: accepted.d.id })),
        ).toBeUndefined()
        await settle(second.shutdown())
        expect(saves.at(-1)?.sequence).toBe(6)

        // A later restart at the expiry boundary must Identify, even though a cache snapshot remains
        now.mockReturnValue(stoppedAt + 60_000)
        const expired = await start()
        await settle(expired.connect())
        expect(resumes).toHaveLength(1)
        expect(logs.withCode("lifecycle.sessionSnapshotIgnored")).toHaveLength(1)
        expect(await settle(expired.guilds.get(fixtures.ids.guild))).toBeUndefined()
    })

    test.each(["invalid-sequence close", "drop then invalid session"] as const)(
        "clears partial replay and outage reads when %s falls back to Identify",
        async (failure) => {
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] })
            const fixtures = createFixtures()
            const commands: number[] = []
            let identifySocket: ScriptSocket | undefined
            let replaySocket: ScriptSocket | undefined
            const replayed = Promise.withResolvers<void>()
            const client = await setup(mode, {
                logging: { level: "silent" },
                cache: { guilds: true, roles: true, channels: true, members: true },
                sharding: {
                    totalShards: 1,
                    refillCaches: false,
                    sessions: {
                        load: async () => ({
                            sessionId: "saved-session",
                            sequence: 41,
                            resumeUrl: gatewayUrl,
                            savedAt: Date.now(),
                            totalShards: 1,
                        }),
                        save: async () => {},
                    },
                },
                transport: {
                    fetch: async (url) =>
                        Response.json(url.endsWith("/.well-known/fluxer") ? hostedDiscoveryDocument : fixtures.guild()),
                    webSocket: () =>
                        new ScriptSocket((socket, op) => {
                            commands.push(op)
                            if (op === 2) identifySocket = socket
                            else if (op === 6 && commands.length === 1) {
                                socket.deliver({ op: 0, s: 42, t: "GUILD_CREATE", d: fixtures.guildCreate() })
                                socket.deliver({ op: 0, s: 43, t: "GUILD_MEMBER_ADD", d: fixtures.member() })
                                replaySocket = socket
                                replayed.resolve()
                            } else if (op === 6) socket.deliver({ op: 9, d: false })
                        }),
                },
            })
            const connected = settle(client.connect())
            // Observe startup rejection even when an earlier assertion fails and cleanup interrupts it
            void connected.catch(() => {})
            await replayed.promise
            expect(await settle(client.guilds.get(fixtures.ids.guild))).toBeDefined()
            replaySocket!.close(failure === "invalid-sequence close" ? 4007 : 1006)
            await advanceUntil(() => identifySocket !== undefined)
            expect(commands).toEqual(failure === "invalid-sequence close" ? [6, 2] : [6, 6, 2])
            expect(await settle(client.guilds.get(fixtures.ids.guild))).toBeUndefined()
            expect(await settle(client.channels.get(fixtures.ids.channel))).toBeUndefined()
            expect(
                await settle(client.roles.get({ guildId: fixtures.ids.guild, id: fixtures.ids.guild })),
            ).toBeUndefined()
            expect(
                await settle(client.members.get({ guildId: fixtures.ids.guild, userId: fixtures.ids.user })),
            ).toBeUndefined()
            // A REST observation made while waiting for the new READY is cleared at readiness too
            await settle(client.guilds.fetch(fixtures.ids.guild))
            expect(await settle(client.guilds.get(fixtures.ids.guild))).toBeDefined()
            identifySocket!.deliver({ op: 0, s: 1, t: "READY", d: { session_id: "new-session", shard: [0, 1] } })
            await connected
            expect(await settle(client.guilds.get(fixtures.ids.guild))).toBeUndefined()
        },
    )

    test("retains replayed guild resources when the saved session resumes successfully", async () => {
        const fixtures = createFixtures()
        const client = await setup(mode, {
            logging: { level: "silent" },
            cache: { guilds: true, roles: true, channels: true, members: true },
            sharding: {
                totalShards: 1,
                refillCaches: false,
                sessions: {
                    load: async () => ({
                        sessionId: "saved-session",
                        sequence: 41,
                        resumeUrl: gatewayUrl,
                        savedAt: Date.now(),
                        totalShards: 1,
                    }),
                    save: async () => {},
                },
            },
            transport: {
                fetch: async () => Response.json(hostedDiscoveryDocument),
                webSocket: () =>
                    new ScriptSocket((socket, op) => {
                        if (op !== 6) return
                        socket.deliver({ op: 0, s: 42, t: "GUILD_CREATE", d: fixtures.guildCreate() })
                        socket.deliver({ op: 0, s: 43, t: "GUILD_MEMBER_ADD", d: fixtures.member() })
                        socket.deliver({ op: 0, s: 44, t: "RESUMED", d: {} })
                    }),
            },
        })
        await settle(client.connect())
        expect(await settle(client.guilds.get(fixtures.ids.guild))).toBeDefined()
        expect(await settle(client.channels.get(fixtures.ids.channel))).toBeDefined()
        expect(await settle(client.roles.get({ guildId: fixtures.ids.guild, id: fixtures.ids.guild }))).toBeDefined()
        expect(
            await settle(client.members.get({ guildId: fixtures.ids.guild, userId: fixtures.ids.user })),
        ).toBeDefined()
    })
})
