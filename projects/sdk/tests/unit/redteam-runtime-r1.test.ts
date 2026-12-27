import * as zlib from "node:zlib"
import { Cause, Clock, Effect, Exit, Fiber } from "effect"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"

const capturedZstd = vi.hoisted(() => ({
    compressors: [] as zlib.ZstdCompress[],
    decompressors: [] as zlib.ZstdDecompress[],
}))

vi.mock("node:zlib", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:zlib")>()
    return {
        ...actual,
        createZstdCompress: (options?: zlib.ZstdOptions) => {
            const stream = actual.createZstdCompress(options)
            capturedZstd.compressors.push(stream)
            return stream
        },
        createZstdDecompress: (options?: zlib.ZstdOptions) => {
            const stream = actual.createZstdDecompress(options)
            capturedZstd.decompressors.push(stream)
            return stream
        },
    }
})
import { ChannelType, type GuildChannel, type GuildThreadChannel } from "../../src/channels.js"
import { ClientClosedError } from "../../src/errors.js"
import type { VoiceState } from "../../src/events.js"
import type { Guild, GuildRole } from "../../src/guilds.js"
import type { Message } from "../../src/messages.js"
import type { CacheSnapshot, CacheSnapshotScope, CacheSnapshotStore } from "../../src/cache-snapshot.js"
import type { CacheChangeHub } from "../../src/internal/cache-changes.js"
import { MessageCache } from "../../src/internal/cache.js"
import {
    cacheSnapshotSyncConfiguration,
    exportClientSnapshot,
    importClientSnapshotDetailed,
} from "../../src/internal/cache-snapshot.js"
import { ChannelCache } from "../../src/internal/channel-cache.js"
import { invalidateDispatch, shardIntake } from "../../src/internal/client/intake.js"
import { validateConfiguration } from "../../src/internal/configuration.js"
import { EventBus } from "../../src/internal/events.js"
import type { QueuedCommand } from "../../src/internal/gateway/commands.js"
import { routeDispatch } from "../../src/internal/gateway/dispatch-table.js"
import { createZstdCodec, ZstdCodecError } from "../../src/internal/gateway/zstd.js"
import { GuildCache } from "../../src/internal/guild-cache.js"
import { LogicalScheduler } from "../../src/internal/logical-scheduler.js"
import { decodeMessage } from "../../src/internal/message.js"
import { PresenceOwner, type GatewayPresenceUpdate, type PresenceTimer } from "../../src/internal/presence.js"
import { rateRoute } from "../../src/internal/rate-limits.js"
import { RestAdmission } from "../../src/internal/rest/admission.js"
import { RestFailure } from "../../src/internal/rest/classify.js"
import { createRateLimitCoordinatorServer } from "../../src/internal/rest/http-coordinator.js"
import * as coordinatorTransport from "../../src/internal/transport/coordinator-server.js"
import { UserCache } from "../../src/internal/user-cache.js"
import { VoiceStateCache, voiceStateCacheKey } from "../../src/internal/voice-cache.js"
import { fixtureHost } from "../support/loopback.js"

afterEach(() => {
    vi.restoreAllMocks()
})

function makeManualScheduler(startMs = 1_000) {
    let current = startMs
    const setCalls: Array<{ readonly handle: object; readonly delay: number; readonly owner: string }> = []
    const clearedHandles = new Set<object>()
    const activeHandles = new Map<object, { readonly callback: () => void; readonly deadline: number }>()
    const scheduler = {
        now: () => current,
        set: (callback: () => void, delayMs: number, owner: string) => {
            const handle = Object.freeze({})
            setCalls.push({ handle, delay: delayMs, owner })
            activeHandles.set(handle, { callback, deadline: current + Math.max(0, delayMs) })
            return handle
        },
        clear: (handle: object | undefined) => {
            if (handle === undefined) return
            if (activeHandles.delete(handle)) clearedHandles.add(handle)
        },
        advance: (deltaMs: number) => {
            current += deltaMs
            for (const [handle, entry] of [...activeHandles.entries()]) {
                if (entry.deadline <= current) {
                    activeHandles.delete(handle)
                    entry.callback()
                }
            }
        },
        get activeCount() {
            return activeHandles.size
        },
        get setCalls() {
            return setCalls
        },
    }
    return scheduler
}

function makeVoiceState(overrides: Partial<VoiceState> = {}): VoiceState {
    return Object.freeze({
        guildId: "100",
        channelId: "200",
        userId: "300",
        connectionId: "conn-1",
        isMuted: false,
        isDeafened: false,
        isSelfMuted: false,
        isSelfDeafened: false,
        isMobile: false,
        isSuppressed: false,
        requestToSpeakTimestamp: null,
        isSelfVideoOn: false,
        isSelfStreaming: false,
        isE2eeCapable: false,
        isPeerToPeer: false,
        isFluxerVoice: false,
        viewerStreamKeys: Object.freeze([]),
        ...overrides,
    })
}

const textChannelFixture = (id: string, guildId = "1", name = `chan-${id}`): GuildChannel =>
    Object.freeze({
        id,
        guildId,
        type: ChannelType.Text,
        name,
        topic: null,
        position: 0,
        parentId: null,
        nsfw: false,
        rateLimitPerUser: 0,
        lastMessageId: null,
        lastPinTimestamp: null,
        permissionOverwrites: Object.freeze([]),
        defaultAutoArchiveDuration: null,
    })

const threadFixture = (id: string, parentId: string, guildId = "1"): GuildThreadChannel =>
    Object.freeze({
        id,
        guildId,
        parentId,
        type: ChannelType.PublicThread,
        name: `thread-${id}`,
        ownerId: "100",
        position: 0,
        rateLimitPerUser: 0,
        lastMessageId: null,
        lastPinTimestamp: null,
        messageCount: 0,
        memberCount: 1,
        totalMessageSent: 0,
        archived: false,
        locked: false,
        autoArchiveMinutes: 1440,
        archiveTimestamp: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        invitable: true,
    })

const guildFixture = (id: string): Guild =>
    Object.freeze({
        id,
        name: `guild-${id}`,
        icon: null,
        banner: null,
        bannerWidth: null,
        bannerHeight: null,
        splash: null,
        splashWidth: null,
        splashHeight: null,
        splashCardAlignment: 0,
        embedSplash: null,
        embedSplashWidth: null,
        embedSplashHeight: null,
        ownerId: "1",
        permissions: null,
        features: Object.freeze([]),
        verificationLevel: 0,
        mfaLevel: 0,
        nsfwLevel: 0,
        explicitContentFilter: 0,
        defaultMessageNotifications: 0,
        disabledOperations: 0,
        messageHistoryCutoff: null,
        vanityUrlCode: null,
        afkChannelId: null,
        afkTimeout: 300,
        systemChannelId: null,
        systemChannelFlags: 0,
        rulesChannelId: null,
        memberCount: null,
    })

const roleFixture = (guildId: string, id: string, position: number): GuildRole =>
    Object.freeze({
        id,
        guildId,
        name: `role-${id}`,
        color: 0,
        position,
        hoistPosition: null,
        permissions: 0n,
        hoist: false,
        mentionable: false,
        managed: false,
    })

const messageFixture = (id: string, channelId = "20"): Message =>
    Object.freeze({
        id,
        channelId,
        guildId: "1",
        type: 0,
        content: `msg-${id}`,
        timestamp: "2026-01-01T00:00:00.000Z",
        editedTimestamp: null,
        author: Object.freeze({
            id: "100",
            username: "tester",
            displayName: "tester",
            discriminator: "0001",
            globalName: null,
            avatar: null,
            avatarColor: null,
            isBot: false,
            isSystem: false,
            flags: 0,
        }),
        flags: 0,
        pinned: false,
        mentionEveryone: false,
        tts: false,
        mentions: Object.freeze([]),
        mentionRoles: Object.freeze([]),
        embeds: Object.freeze([]),
        attachments: Object.freeze([]),
        stickers: Object.freeze([]),
        reactions: Object.freeze([]),
        call: null,
        messageReference: null,
        messageSnapshots: Object.freeze([]),
        nonce: null,
        referencedMessage: null,
    })

describe("RestAdmission queue compaction and re-entrancy", () => {
    test("trims trailing holes and compacts interior dead slots even while head remains blocked", async () => {
        const logical = new LogicalScheduler(Effect.runSync(Clock.Clock))
        const admission = new RestAdmission(logical, {
            concurrency: 2,
            concurrencyScales: false,
            mediaConcurrency: 2,
            maxQueued: 512,
            queuedJsonMaxBytes: 1_048_576,
            defaultTimeoutMs: 30_000,
            coordinatorTimeoutMs: 250,
        })
        onTestFinished(() => admission.close())

        // Pin head on a paused route
        const blocked = rateRoute("GET", "/channels/10/messages", "10")
        const blockedRoute = blocked.key
        admission.rates.pause(blocked.provisional, logical.now() + 60_000, logical.now())
        const headFiber = Effect.runFork(admission.acquire({ route: blockedRoute, bytes: 100 }))
        await vi.waitFor(() => expect(admission.diagnostics().queuedRequests).toBe(1))

        // Drain 200 sequential unblocked requests behind the blocked head
        for (let index = 0; index < 200; index += 1) {
            const release = await Effect.runPromise(admission.acquire({ route: `route:fast:${index}`, bytes: 10 }))
            release()
        }
        expect(admission.diagnostics().queuedRequests).toBe(1)
        expect(admission.diagnostics().queuedJsonBytes).toBe(100)

        // Hold both active slots, queue 90 middle requests + 1 blocked tail, then cancel 80 middle entries to trigger interior compaction
        const hold1 = await Effect.runPromise(admission.acquire({ route: "route:hold:1", bytes: 5 }))
        const hold2 = await Effect.runPromise(admission.acquire({ route: "route:hold:2", bytes: 5 }))
        const middleFibers: Array<Fiber.Fiber<() => void, unknown>> = []
        for (let index = 0; index < 90; index += 1) {
            middleFibers.push(Effect.runFork(admission.acquire({ route: `route:mid:${index}`, bytes: 10 })))
        }
        const tailFiber = Effect.runFork(admission.acquire({ route: blockedRoute, bytes: 200 }))
        await vi.waitFor(() => expect(admission.diagnostics().queuedRequests).toBe(92))

        for (let index = 0; index < 80; index += 1) {
            await Effect.runPromise(Fiber.interrupt(middleFibers[index]!))
        }
        // Remaining queued: head (100) + 10 middle (100) + tail (200) = 12 entries, 400 bytes
        expect(admission.diagnostics().queuedRequests).toBe(12)
        expect(admission.diagnostics().queuedJsonBytes).toBe(400)

        // Cancelling the compacted tail entry still locates its updated queuedIndex accurately
        await Effect.runPromise(Fiber.interrupt(tailFiber))
        expect(admission.diagnostics().queuedRequests).toBe(11)
        expect(admission.diagnostics().queuedJsonBytes).toBe(200)

        // Release active slots and drain remaining 10 middle entries
        hold1()
        hold2()
        for (let index = 80; index < 90; index += 1) {
            const release = await Effect.runPromise(Fiber.join(middleFibers[index]!))
            release()
        }
        expect(admission.diagnostics().queuedRequests).toBe(1)
        expect(admission.diagnostics().queuedJsonBytes).toBe(100)

        await Effect.runPromise(Fiber.interrupt(headFiber))
        expect(admission.diagnostics().queuedRequests).toBe(0)
        expect(admission.diagnostics().queuedJsonBytes).toBe(0)
    })

    test("handles synchronous close() inside onRateLimitWait during #grantSlot without corrupting bytes or active slots", async () => {
        const scheduler = makeManualScheduler(1_000)
        const admission = new RestAdmission(scheduler as unknown as LogicalScheduler, {
            concurrency: 2,
            concurrencyScales: false,
            mediaConcurrency: 2,
            maxQueued: 16,
            queuedJsonMaxBytes: 10_000,
            defaultTimeoutMs: 30_000,
            coordinatorTimeoutMs: 250,
        })
        onTestFinished(() => admission.close())

        // Enter unidentified client pause and advance so probeFiber becomes the in-flight probe
        admission.pauseClient(1_100, 0)
        const probeFiber = Effect.runFork(admission.acquire({ route: "route:probe", bytes: 50 }))
        await vi.waitFor(() => expect(admission.diagnostics().queuedRequests).toBe(1))

        scheduler.advance(100)
        const probeRelease = await Effect.runPromise(Fiber.join(probeFiber))
        expect(admission.probeState.kind).toBe("inFlight")
        expect(admission.diagnostics().activeRequests).toBe(1)

        // Enqueue waiter while probe is inFlight -> probeHeldAt is recorded without firing #notifyProactiveWait
        let waitedCalled = false
        const waiterFiber = Effect.runFork(
            admission.acquire({
                route: "route:waiter",
                bytes: 75,
                onRateLimitWait: () => {
                    waitedCalled = true
                    admission.close()
                },
            }),
        )
        await vi.waitFor(() => expect(admission.diagnostics().queuedRequests).toBe(1))
        expect(waitedCalled).toBe(false)

        // Probe responds -> #grantSlot runs waiterFiber's onRateLimitWait which calls admission.close()
        scheduler.advance(50)
        admission.responded(probeRelease)
        probeRelease()

        const waiterExit = await Effect.runPromiseExit(Fiber.join(waiterFiber))
        expect(waitedCalled).toBe(true)
        expect(Exit.isFailure(waiterExit)).toBe(true)
        if (Exit.isFailure(waiterExit)) {
            expect(Cause.squash(waiterExit.cause)).toBeInstanceOf(ClientClosedError)
        }
        expect(admission.diagnostics().activeRequests).toBe(0)
        expect(admission.diagnostics().queuedRequests).toBe(0)
        expect(admission.diagnostics().queuedJsonBytes).toBe(0)
        expect(scheduler.activeCount).toBe(0)
    })

    test("handles synchronous pauseGlobal() inside onRateLimitWait without leaking timers or corrupting state", async () => {
        const scheduler = makeManualScheduler(1_000)
        const admission = new RestAdmission(scheduler as unknown as LogicalScheduler, {
            concurrency: 2,
            concurrencyScales: false,
            mediaConcurrency: 2,
            maxQueued: 16,
            queuedJsonMaxBytes: 10_000,
            defaultTimeoutMs: 30_000,
            coordinatorTimeoutMs: 250,
        })
        onTestFinished(() => admission.close())

        // Enter unidentified client pause and advance so probeFiber becomes the in-flight probe
        admission.pauseClient(1_100, 0)
        const probeFiber = Effect.runFork(admission.acquire({ route: "route:probe", bytes: 50 }))
        await vi.waitFor(() => expect(admission.diagnostics().queuedRequests).toBe(1))

        scheduler.advance(100)
        const probeRelease = await Effect.runPromise(Fiber.join(probeFiber))
        expect(admission.probeState.kind).toBe("inFlight")

        // Enqueue waiters while probe is inFlight so #grantSlot fires waiterFiber's onRateLimitWait
        let observerFired = false
        const waiterFiber = Effect.runFork(
            admission.acquire({
                route: "route:waiter",
                bytes: 75,
                onRateLimitWait: () => {
                    observerFired = true
                    admission.pauseGlobal(scheduler.now() + 5_000)
                },
            }),
        )
        const shortDeadlineFiber = Effect.runFork(
            admission.acquire({
                route: "route:short",
                bytes: 60,
                deadline: 1_500,
            }),
        )
        const longDeadlineFiber = Effect.runFork(
            admission.acquire({
                route: "route:long",
                bytes: 80,
                deadline: 20_000,
            }),
        )
        await vi.waitFor(() => expect(admission.diagnostics().queuedRequests).toBe(3))
        expect(observerFired).toBe(false)

        scheduler.advance(25)

        // Probe responds -> waiter is granted and triggers pauseGlobal(+5_000) synchronously
        // Re-entrant dirty pass must fail shortDeadlineFiber immediately and leave only longDeadlineFiber waiting
        admission.responded(probeRelease)
        probeRelease()

        const waiterRelease = await Effect.runPromise(Fiber.join(waiterFiber))
        expect(observerFired).toBe(true)
        const shortExit = await Effect.runPromiseExit(Fiber.join(shortDeadlineFiber))
        expect(Exit.isFailure(shortExit)).toBe(true)
        if (Exit.isFailure(shortExit)) {
            expect(Cause.squash(shortExit.cause)).toBeInstanceOf(RestFailure)
            expect((Cause.squash(shortExit.cause) as RestFailure).reason).toBe("rateLimit")
        }

        expect(admission.diagnostics().activeRequests).toBe(1)
        expect(admission.diagnostics().queuedRequests).toBe(1)
        expect(admission.diagnostics().queuedJsonBytes).toBe(80)
        // Exactly one queue wakeup timer and one hold-report timer should be active
        expect(scheduler.activeCount).toBe(2)

        waiterRelease()
        scheduler.advance(5_000)
        const longRelease = await Effect.runPromise(Fiber.join(longDeadlineFiber))
        longRelease()
        expect(admission.diagnostics().activeRequests).toBe(0)
        expect(admission.diagnostics().queuedRequests).toBe(0)
        expect(admission.diagnostics().queuedJsonBytes).toBe(0)
        expect(scheduler.activeCount).toBe(0)
    })

    test("handles synchronous pauseGlobal() inside #notifyProactiveWait without leaking timers", async () => {
        const scheduler = makeManualScheduler(1_000)
        const admission = new RestAdmission(scheduler as unknown as LogicalScheduler, {
            concurrency: 2,
            concurrencyScales: false,
            mediaConcurrency: 2,
            maxQueued: 16,
            queuedJsonMaxBytes: 10_000,
            defaultTimeoutMs: 30_000,
            coordinatorTimeoutMs: 250,
        })
        onTestFinished(() => admission.close())

        const paused = rateRoute("GET", "/channels/11/messages", "11")
        const pausedRoute = paused.key
        admission.rates.pause(paused.provisional, 1_200, 1_000)
        let escalated = false
        const firstFiber = Effect.runFork(
            admission.acquire({
                route: pausedRoute,
                bytes: 40,
                deadline: 10_000,
                onRateLimitWait: () => {
                    if (escalated) return
                    escalated = true
                    admission.pauseGlobal(3_000)
                },
            }),
        )
        const secondFiber = Effect.runFork(
            admission.acquire({
                route: "route:other",
                bytes: 30,
                deadline: 2_000,
            }),
        )
        await vi.waitFor(() => expect(escalated).toBe(true))

        const secondExit = await Effect.runPromiseExit(Fiber.join(secondFiber))
        expect(Exit.isFailure(secondExit)).toBe(true)
        if (Exit.isFailure(secondExit)) {
            expect(Cause.squash(secondExit.cause)).toBeInstanceOf(RestFailure)
            expect((Cause.squash(secondExit.cause) as RestFailure).reason).toBe("rateLimit")
        }
        expect(admission.diagnostics().queuedRequests).toBe(1)
        expect(admission.diagnostics().queuedJsonBytes).toBe(40)
        // Exactly one queue timer and one hold timer active, zero leaked timers
        expect(scheduler.activeCount).toBe(2)

        scheduler.advance(2_000)
        const firstRelease = await Effect.runPromise(Fiber.join(firstFiber))
        firstRelease()
        expect(admission.diagnostics().queuedRequests).toBe(0)
        expect(admission.diagnostics().queuedJsonBytes).toBe(0)
        expect(scheduler.activeCount).toBe(0)
    })

    test("isolates throwing onRateLimitWait during proactive wait and probe grant and re-arms timer on pump faults", async () => {
        const scheduler = makeManualScheduler(1_000)
        const admission = new RestAdmission(scheduler as unknown as LogicalScheduler, {
            concurrency: 2,
            concurrencyScales: false,
            mediaConcurrency: 2,
            maxQueued: 16,
            queuedJsonMaxBytes: 10_000,
            defaultTimeoutMs: 30_000,
            coordinatorTimeoutMs: 250,
        })
        onTestFinished(() => admission.close())

        // 1. Throwing onRateLimitWait during #notifyProactiveWait must not drop timer re-arming or stall waiters
        const paused = rateRoute("GET", "/channels/99/messages", "99")
        admission.rates.pause(paused.provisional, 1_500, 1_000)
        let proactiveThrows = 0
        const throwingProactive = Effect.runFork(
            admission.acquire({
                route: paused.key,
                bytes: 20,
                onRateLimitWait: () => {
                    proactiveThrows++
                    throw new Error("observer proactive fault")
                },
            }),
        )
        const siblingWaiter = Effect.runFork(admission.acquire({ route: paused.key, bytes: 20 }))
        await vi.waitFor(() => expect(proactiveThrows).toBe(1))
        expect(admission.diagnostics().queuedRequests).toBe(2)
        expect(scheduler.activeCount).toBeGreaterThanOrEqual(1)

        scheduler.advance(500)
        const r1 = await Effect.runPromise(Fiber.join(throwingProactive))
        const r2 = await Effect.runPromise(Fiber.join(siblingWaiter))
        r1()
        r2()
        expect(admission.diagnostics().activeRequests).toBe(0)
        expect(admission.diagnostics().queuedRequests).toBe(0)

        // 2. Throwing onRateLimitWait during #grantSlot (probe wait) must NOT strand the granted fiber or drop timer
        admission.pauseClient(scheduler.now() + 100, 0)
        const probeFiber = Effect.runFork(admission.acquire({ route: "route:probe2", bytes: 25 }))
        await vi.waitFor(() => expect(admission.diagnostics().queuedRequests).toBe(1))
        scheduler.advance(100)
        const probeRelease = await Effect.runPromise(Fiber.join(probeFiber))
        expect(admission.probeState.kind).toBe("inFlight")

        const pausedAfter = rateRoute("GET", "/channels/98/messages", "98")
        admission.rates.pause(pausedAfter.provisional, scheduler.now() + 800, scheduler.now())
        let probeObserverThrows = 0
        const grantedThrowingFiber = Effect.runFork(
            admission.acquire({
                route: "route:probe-waiter",
                bytes: 30,
                onRateLimitWait: () => {
                    probeObserverThrows++
                    throw new Error("observer probe fault")
                },
            }),
        )
        const delayedAfterProbe = Effect.runFork(admission.acquire({ route: pausedAfter.key, bytes: 30 }))
        await vi.waitFor(() => expect(admission.diagnostics().queuedRequests).toBe(2))

        scheduler.advance(50)
        admission.responded(probeRelease)
        probeRelease()

        // Granted fiber MUST still resolve with its release handle instead of hanging forever
        const grantedRelease = await Effect.runPromise(Fiber.join(grantedThrowingFiber))
        expect(probeObserverThrows).toBe(1)
        grantedRelease()

        // Delayed waiter behind it still had its wakeup timer armed and drains on advance
        scheduler.advance(800)
        const delayedRelease = await Effect.runPromise(Fiber.join(delayedAfterProbe))
        delayedRelease()
        expect(admission.diagnostics().activeRequests).toBe(0)
        expect(admission.diagnostics().queuedRequests).toBe(0)

        // 3. Unexpected exception escaping #pumpOnce still re-arms #timer in #pump() finally when queued > 0
        const routeFault = rateRoute("GET", "/channels/97/messages", "97")
        admission.rates.pause(routeFault.provisional, scheduler.now() + 400, scheduler.now())
        const existingWaiter = Effect.runFork(admission.acquire({ route: routeFault.key, bytes: 10 }))
        await vi.waitFor(() => expect(admission.diagnostics().queuedRequests).toBe(1))
        const holdForPump = await Effect.runPromise(admission.acquire({ route: "route:trigger", bytes: 5 }))

        const origWait = admission.rates.wait.bind(admission.rates)
        let throwOnce = true
        vi.spyOn(admission.rates, "wait").mockImplementation((route, now, firm) => {
            if (throwOnce && !firm) {
                throwOnce = false
                throw new Error("unexpected rates fault")
            }
            return origWait(route, now, firm)
        })
        // Releasing holdForPump invokes #pump() which throws inside #pumpOnce() after clearing #timer;
        // #pump() finally must re-arm #timer so existingWaiter still wakes up at +400ms
        expect(() => holdForPump()).toThrow("unexpected rates fault")
        expect(admission.diagnostics().queuedRequests).toBe(1)
        expect(scheduler.activeCount).toBeGreaterThanOrEqual(1)
        scheduler.advance(400)
        const faultRelease = await Effect.runPromise(Fiber.join(existingWaiter))
        faultRelease()
        expect(admission.diagnostics().queuedRequests).toBe(0)
    })
})

describe("VoiceStateCache sync accuracy and missing voice_states intake", () => {
    test("invalidates isGuildSynced on expiry, capacity eviction, manual delete, failed store and incomplete replaceGuild", () => {
        let now = 1_000
        const reported: unknown[] = []
        let failNextAge = false
        const cache = new VoiceStateCache(
            {
                maxEntries: 2,
                maxBytes: 1_000_000,
                maxAgeMs: () => {
                    if (failNextAge) throw new Error("age policy fault")
                    return 5_000
                },
            },
            () => now,
            undefined,
            undefined,
            (error) => void reported.push(error),
        )
        onTestFinished(() => cache.close())

        // 1. Complete replaceGuild marks synced and expiry clears sync via purge() in isGuildSynced()
        const s1 = makeVoiceState({ guildId: "100", connectionId: "c1" })
        cache.replaceGuild("100", [s1])
        expect(cache.isGuildSynced("100")).toBe(true)
        now = 7_000
        expect(cache.isGuildSynced("100")).toBe(false)

        // 2. Capacity eviction clears sync of the evicted guild
        const g1 = makeVoiceState({ guildId: "100", connectionId: "c1" })
        const g2a = makeVoiceState({ guildId: "200", connectionId: "c2a" })
        const g2b = makeVoiceState({ guildId: "200", connectionId: "c2b" })
        cache.replaceGuild("100", [g1])
        expect(cache.isGuildSynced("100")).toBe(true)
        cache.replaceGuild("200", [g2a, g2b])
        expect(cache.isGuildSynced("100")).toBe(false)
        expect(cache.isGuildSynced("200")).toBe(true)

        // 3. Normal disconnect keeps sync while manual delete clears sync
        cache.upsert(makeVoiceState({ guildId: "200", connectionId: "c2a", channelId: null }))
        expect(cache.isGuildSynced("200")).toBe(true)
        expect(cache.delete("200", "c2b")).toBe(true)
        expect(cache.isGuildSynced("200")).toBe(false)

        // 4. Failed #storeState on retentionAge error clears sync and removes the stale previous entry
        const existing = makeVoiceState({ guildId: "300", connectionId: "c3", isMuted: false })
        cache.replaceGuild("300", [existing])
        expect(cache.isGuildSynced("300")).toBe(true)
        failNextAge = true
        cache.upsert(makeVoiceState({ guildId: "300", connectionId: "c3", isMuted: true }))
        failNextAge = false
        expect(reported).toHaveLength(1)
        expect(cache.isGuildSynced("300")).toBe(false)
        expect(cache.peek("300", "c3")).toBeUndefined()

        // 5. Incomplete replaceGuild exceeding maxEntries does not mark synced
        const a = makeVoiceState({ guildId: "400", connectionId: "a" })
        const b = makeVoiceState({ guildId: "400", connectionId: "b" })
        const c = makeVoiceState({ guildId: "400", connectionId: "c" })
        cache.replaceGuild("400", [a, b, c])
        expect(cache.isGuildSynced("400")).toBe(false)

        // 6. Empty snapshot with positive capacity IS synced, while maxAgeMs: 0 or maxEntries: 0 is NOT
        cache.replaceGuild("500", [])
        expect(cache.isGuildSynced("500")).toBe(true)

        const zeroAge = new VoiceStateCache({ maxEntries: 10, maxBytes: 1_000_000, maxAgeMs: 0 }, () => now)
        onTestFinished(() => zeroAge.close())
        zeroAge.replaceGuild("500", [])
        expect(zeroAge.isGuildSynced("500")).toBe(false)

        const zeroEntries = new VoiceStateCache({ maxEntries: 0, maxBytes: 1_000_000, maxAgeMs: 5_000 }, () => now)
        onTestFinished(() => zeroEntries.close())
        zeroEntries.replaceGuild("500", [])
        expect(zeroEntries.isGuildSynced("500")).toBe(false)
    })

    test("routeDispatch + shardIntake marks synced on voice_states: [] and clears sync when voice_states is omitted", () => {
        const voiceStates = new VoiceStateCache({ maxEntries: 50, maxBytes: 1_000_000, maxAgeMs: null }, () => 1_000)
        const userCache = new UserCache({}, () => 1_000)
        onTestFinished(() => {
            voiceStates.close()
            userCache.close()
        })
        const intake = shardIntake({
            cache: undefined,
            resources: undefined,
            channelCache: undefined,
            userCache,
            voiceStates,
            logging: { log: () => {} } as never,
            botUserId: "1",
            botUser: undefined,
        })
        const dispatch = (type: string, body: unknown) =>
            routeDispatch(
                type,
                body,
                { messageDecoder: (raw) => decodeMessage(raw), inviteBase: "https://fluxer.gg" },
                {
                    emit: (event, value) => void intake.event(event, value),
                    guildCache: intake.guild,
                    bytes: 256,
                },
            )

        const baseGuild = {
            id: "100",
            properties: { id: "100", name: "Voice Guild", owner_id: "1", features: [] },
        }

        // GUILD_CREATE with voice_states: [] emits voiceStateSnapshot and marks guild synced
        expect(dispatch("GUILD_CREATE", { ...baseGuild, voice_states: [] }).kind).toBe("delivered")
        expect(voiceStates.isGuildSynced("100")).toBe(true)

        // GUILD_CREATE omitting voice_states clears sync instead of false-syncing
        expect(dispatch("GUILD_CREATE", baseGuild).kind).toBe("delivered")
        expect(voiceStates.isGuildSynced("100")).toBe(false)

        // Available GUILD_SYNC with voice_states: [] marks synced
        expect(dispatch("GUILD_SYNC", { ...baseGuild, unavailable: false, voice_states: [] }).kind).toBe("delivered")
        expect(voiceStates.isGuildSynced("100")).toBe(true)

        // Available GUILD_SYNC omitting voice_states clears sync
        expect(dispatch("GUILD_SYNC", { ...baseGuild, unavailable: false }).kind).toBe("delivered")
        expect(voiceStates.isGuildSynced("100")).toBe(false)
    })

    test("importEntries invalidates isGuildSynced, malformed CHANNEL_DELETE invalidates affected guild sync, and empty/missing channelId entries are rejected", () => {
        const now = 1_000
        const voiceStates = new VoiceStateCache({ maxEntries: 32, maxBytes: 1_000_000, maxAgeMs: null }, () => now)
        const userCache = new UserCache({}, () => now)
        onTestFinished(() => {
            voiceStates.close()
            userCache.close()
        })

        // 1. Hydrating snapshot entries into a synced guild invalidates isGuildSynced
        const g1a = makeVoiceState({ guildId: "100", channelId: "200", userId: "300", connectionId: "conn-1" })
        const g1b = makeVoiceState({ guildId: "100", channelId: "201", userId: "301", connectionId: "conn-2" })
        const g2a = makeVoiceState({ guildId: "200", channelId: "300", userId: "400", connectionId: "conn-3" })
        voiceStates.replaceGuild("100", [g1a, g1b])
        voiceStates.replaceGuild("200", [g2a])
        expect(voiceStates.isGuildSynced("100")).toBe(true)
        expect(voiceStates.isGuildSynced("200")).toBe(true)

        const hydrated = voiceStates.importEntries(
            [
                {
                    key: voiceStateCacheKey("100", "conn-hydrated"),
                    value: makeVoiceState({
                        guildId: "100",
                        channelId: "200",
                        userId: "302",
                        connectionId: "conn-hydrated",
                    }),
                    expiresAt: null,
                },
            ],
            { overwriteExisting: true, wallNow: now },
        )
        expect(hydrated.imported).toBe(1)
        expect(voiceStates.isGuildSynced("100")).toBe(false)
        expect(voiceStates.isGuildSynced("200")).toBe(true)

        // 2. Malformed CHANNEL_DELETE lacking guild_id invalidates synced state for guilds with entries in that channel
        voiceStates.replaceGuild("100", [g1a, g1b])
        expect(voiceStates.isGuildSynced("100")).toBe(true)
        invalidateDispatch(
            {
                cache: undefined,
                resources: undefined,
                channelCache: undefined,
                userCache,
                voiceStates,
                logging: { log: () => undefined } as never,
                botUserId: undefined,
                botUser: undefined,
            },
            "CHANNEL_DELETE",
            { id: "200" },
        )
        expect(voiceStates.peek("100", "conn-1")).toBeUndefined()
        expect(voiceStates.peek("100", "conn-2")).toEqual(g1b)
        expect(voiceStates.isGuildSynced("100")).toBe(false)
        expect(voiceStates.isGuildSynced("200")).toBe(true)

        // 3. VoiceStateCache.importEntries and cache-snapshot isVoiceStateValue reject null, undefined, empty and non-string channelId
        const badChannelEntries = [
            {
                key: voiceStateCacheKey("100", "bad-null"),
                value: makeVoiceState({ guildId: "100", channelId: null, connectionId: "bad-null" }),
                expiresAt: null,
            },
            {
                key: voiceStateCacheKey("100", "bad-empty"),
                value: makeVoiceState({ guildId: "100", channelId: "", connectionId: "bad-empty" }),
                expiresAt: null,
            },
            {
                key: voiceStateCacheKey("100", "bad-undef"),
                value: makeVoiceState({
                    guildId: "100",
                    channelId: undefined as unknown as string,
                    connectionId: "bad-undef",
                }),
                expiresAt: null,
            },
            {
                key: voiceStateCacheKey("100", "bad-num"),
                value: makeVoiceState({ guildId: "100", channelId: 123 as unknown as string, connectionId: "bad-num" }),
                expiresAt: null,
            },
        ]
        const directBad = voiceStates.importEntries(badChannelEntries, { overwriteExisting: true, wallNow: now })
        expect(directBad.imported).toBe(0)
        expect(directBad.skipped).toBe(4)

        const meta = {
            totalShards: 1,
            shardIds: [0],
            messageFields: null,
            clientFingerprint: "0123456789abcdef0123456789abcdef",
            closingOrClosed: () => false,
            wallNow: () => now,
        }
        const baseSnap = exportClientSnapshot(
            { cache: undefined, resources: undefined, channelCache: undefined, userCache, voiceStates },
            meta,
        )
        const snapWithBadVoice = {
            ...baseSnap,
            entries: {
                ...baseSnap.entries,
                voiceStates: badChannelEntries,
            },
        }
        const targetVoice = new VoiceStateCache({ maxEntries: 32, maxBytes: 1_000_000, maxAgeMs: null }, () => now)
        const targetUsers = new UserCache({}, () => now)
        onTestFinished(() => {
            targetVoice.close()
            targetUsers.close()
        })
        const snapRes = importClientSnapshotDetailed(
            {
                cache: undefined,
                resources: undefined,
                channelCache: undefined,
                userCache: targetUsers,
                voiceStates: targetVoice,
            },
            meta,
            snapWithBadVoice,
        )
        expect(snapRes.report.rejected).toBe(false)
        expect(snapRes.report.imported).toBe(0)
        expect(snapRes.report.skipped).toBe(4)
        expect(targetVoice.entries(10)).toEqual([])
    })
})

describe("zstd codec idle stream teardown and near-limit incompressible payloads", () => {
    test("destroys both native zstd streams on idle error or unexpected close of either stream", async () => {
        capturedZstd.compressors.length = 0
        capturedZstd.decompressors.length = 0

        // 1. Idle error on decompressor tears down sibling compressor too
        const codec1 = createZstdCodec()
        onTestFinished(() => codec1.destroy())
        expect(capturedZstd.compressors).toHaveLength(1)
        expect(capturedZstd.decompressors).toHaveLength(1)
        capturedZstd.decompressors[0]!.emit("error", new Error("idle zstd stream fault"))
        expect(capturedZstd.compressors[0]!.destroyed).toBe(true)
        expect(capturedZstd.decompressors[0]!.destroyed).toBe(true)
        await expect(codec1.compress('{"op":1,"d":null}')).rejects.toSatisfy(
            (error: unknown) => error instanceof ZstdCodecError && error.reason === "destroyed",
        )

        // 2. Unexpected close on compressor tears down sibling decompressor too
        const codec2 = createZstdCodec()
        onTestFinished(() => codec2.destroy())
        expect(capturedZstd.compressors).toHaveLength(2)
        expect(capturedZstd.decompressors).toHaveLength(2)
        capturedZstd.compressors[1]!.destroy()
        await vi.waitFor(() => expect(capturedZstd.decompressors[1]!.destroyed).toBe(true))
        await expect(codec2.decompress(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]))).rejects.toSatisfy(
            (error: unknown) => error instanceof ZstdCodecError && error.reason === "destroyed",
        )
    })

    test("compresses valid 16,380-byte incompressible UTF-8 payloads without triggering outboundTooLarge", async () => {
        const codec = createZstdCodec({ maxDecompressedBytes: 64_000, maxOutboundBytes: 16_384 })
        const peer = createZstdCodec({ maxDecompressedBytes: 64_000, maxOutboundBytes: 16_384 })
        onTestFinished(() => {
            codec.destroy()
            peer.destroy()
        })

        // Deterministic high-entropy valid JSON + UTF-8 payload spanning >200 unique byte values so zstd emits a raw block (>16,384 bytes)
        let state = 0x12345678
        const next = () => {
            state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
            return state
        }
        let body = '{"op":14,"d":"'
        while (Buffer.byteLength(body, "utf8") < 16_374) {
            const roll = next() % 100
            if (roll < 68) {
                const code = 0x20 + (next() % 95)
                if (code === 0x22 || code === 0x5c) continue
                body += String.fromCharCode(code)
            } else if (roll < 93) {
                body += String.fromCodePoint(0x80 + (next() % (0x800 - 0x80)))
            } else {
                const lead = next() % 16
                if (lead === 0) body += String.fromCodePoint(0x800 + (next() % 0x800))
                else if (lead === 13) body += String.fromCodePoint(0xd000 + (next() % 0x800))
                else body += String.fromCodePoint((lead << 12) + (next() % 0x1000))
            }
        }
        while (Buffer.byteLength(body, "utf8") < 16_378) body += "x"
        const payload = `${body}"}`
        expect(Buffer.byteLength(payload, "utf8")).toBe(16_380)
        expect(() => JSON.parse(payload)).not.toThrow()

        const compressed = await codec.compress(payload)
        // Zstd frame header + raw block header pushes incompressible output past 16,384 bytes
        expect(compressed.byteLength).toBeGreaterThan(16_384)
        const decoded = await peer.decompress(compressed)
        expect(decoded.toString("utf8")).toBe(payload)

        // Payloads exceeding 16,384 UTF-8 bytes still reject cleanly with outboundTooLarge
        await expect(codec.compress("a".repeat(16_385))).rejects.toSatisfy(
            (error: unknown) => error instanceof ZstdCodecError && error.reason === "outboundTooLarge",
        )
    })
})

describe("HTTP rate-limit coordinator steady-state error handling", () => {
    test("attaches a persistent error listener after listen so post-listen socket errors do not crash Node", async () => {
        const realCreateServer = coordinatorTransport.createServer
        let capturedServer: coordinatorTransport.Server | undefined
        vi.spyOn(coordinatorTransport, "createServer").mockImplementation((listener) => {
            capturedServer = realCreateServer(listener)
            return capturedServer
        })

        const server = createRateLimitCoordinatorServer({ host: await fixtureHost(), port: 0 })
        onTestFinished(() => server.close())

        const url = await server.start()
        expect(capturedServer).toBeDefined()
        expect(capturedServer!.listenerCount("error")).toBeGreaterThanOrEqual(1)

        // Emitting a post-listen server error must not throw an uncaught EventEmitter error
        expect(() => capturedServer!.emit("error", new Error("EMFILE accept error"))).not.toThrow()

        const response = await fetch(`${url}/health`)
        expect(response.status).toBe(200)
        const body = (await response.json()) as { ok: boolean }
        expect(body.ok).toBe(true)
    })
})

describe("PresenceOwner.set retry after settled(false)", () => {
    test("reschedules unsynced sessions when retrying identical presence after a dropped send without force", () => {
        let now = 0
        const timers = new Map<number, { readonly callback: () => void; readonly at: number }>()
        let nextTimerId = 1
        const timer: PresenceTimer = {
            now: () => now,
            set: (callback, delay) => {
                const id = nextTimerId++
                timers.set(id, { callback, at: now + delay })
                return id
            },
            clear: (handle) => {
                timers.delete(handle as number)
            },
        }
        const advanceTo = (targetMs: number) => {
            now = targetMs
            for (const [id, entry] of [...timers]) {
                if (entry.at <= now) {
                    timers.delete(id)
                    entry.callback()
                }
            }
        }

        const owner = new PresenceOwner(timer)
        onTestFinished(() => owner.close())

        const shard0Sends: GatewayPresenceUpdate[] = []
        const shard1Sends: GatewayPresenceUpdate[] = []
        const shard1Settlers: Array<(sent: boolean) => void> = []

        owner.attach(
            (update, settled) => {
                shard0Sends.push(update)
                settled?.(true)
                return undefined
            },
            undefined,
            "identify",
            0,
        )
        owner.attach(
            (update, settled) => {
                shard1Sends.push(update)
                if (settled) shard1Settlers.push(settled)
                const handle: QueuedCommand = {
                    replace: () => {},
                    cancel: () => {},
                }
                return handle
            },
            undefined,
            "identify",
            1,
        )

        expect(owner.set({ status: "dnd", customStatus: { text: "working" } })).toBeUndefined()
        advanceTo(0)
        expect(shard0Sends).toHaveLength(1)
        expect(shard1Sends).toHaveLength(1)

        // Shard 1 fails to deliver the presence update
        shard1Settlers.shift()!(false)

        // Retrying the identical presence without { force: true } reschedules only unsynced shard 1
        expect(owner.set({ status: "dnd", customStatus: { text: "working" } })).toBeUndefined()
        advanceTo(0)
        expect(shard0Sends).toHaveLength(1)
        expect(shard1Sends).toHaveLength(2)

        // Once shard 1 succeeds, repeating the same presence short-circuits on both shards
        shard1Settlers.shift()!(true)
        expect(owner.set({ status: "dnd", customStatus: { text: "working" } })).toBeUndefined()
        advanceTo(10_000)
        expect(shard0Sends).toHaveLength(1)
        expect(shard1Sends).toHaveLength(2)
    })

    test("guards synchronous settled(false) + undefined return in #flush and #flushMembers so failed sends are not marked sent", () => {
        let now = 0
        const timers = new Map<number, { readonly callback: () => void; readonly at: number }>()
        let nextTimerId = 1
        const timer: PresenceTimer = {
            now: () => now,
            set: (callback, delay) => {
                const id = nextTimerId++
                timers.set(id, { callback, at: now + delay })
                return id
            },
            clear: (handle) => {
                timers.delete(handle as number)
            },
        }
        const advanceTo = (targetMs: number) => {
            now = targetMs
            for (const [id, entry] of [...timers]) {
                if (entry.at <= now) {
                    timers.delete(id)
                    entry.callback()
                }
            }
        }

        const owner = new PresenceOwner(timer)
        onTestFinished(() => owner.close())

        let failPresenceSync = true
        let presenceSendCount = 0
        let failMemberSync = true
        let memberSendCount = 0

        owner.attach(
            (_update, settled) => {
                presenceSendCount++
                if (failPresenceSync) {
                    settled?.(false)
                    settled?.(true) // Duplicate call must be ignored by completed guard
                } else {
                    settled?.(true)
                }
                return undefined
            },
            (_update, settled) => {
                memberSendCount++
                if (failMemberSync) {
                    settled?.(false)
                    settled?.(true) // Duplicate call must be ignored by completed guard
                } else {
                    settled?.(true)
                }
                return undefined
            },
            "identify",
            0,
        )

        // 1. Presence #flush: synchronous settled(false) + undefined return must NOT advance sentVersion
        expect(owner.set({ status: "idle" })).toBeUndefined()
        advanceTo(0)
        expect(presenceSendCount).toBe(1)

        // Retrying the identical presence without force MUST re-send because previous flush settled(false)
        failPresenceSync = false
        expect(owner.set({ status: "idle" })).toBeUndefined()
        advanceTo(0)
        expect(presenceSendCount).toBe(2)

        // Now that it succeeded, repeating identical presence short-circuits
        expect(owner.set({ status: "idle" })).toBeUndefined()
        advanceTo(10_000)
        expect(presenceSendCount).toBe(2)

        // 2. Member subscriptions #flushMembers: synchronous settled(false) + undefined return must NOT mark guild sent
        expect(owner.setMembers("100", ["10", "20"])).toBeUndefined()
        advanceTo(10_000)
        expect(memberSendCount).toBe(1)

        // Clearing member selection when initial send settled(false) must NOT emit a pointless clear frame because guild was never marked sent!
        failMemberSync = false
        expect(owner.setMembers("100", [])).toBeUndefined()
        advanceTo(20_000)
        expect(memberSendCount).toBe(1)
    })
})

describe("ChannelCache.getGuild atomic guild read", () => {
    test("purges once, returns only non-thread channels, records hits/misses and promotes LRU", () => {
        let now = 0
        const cache = new ChannelCache({ maxEntries: 4, maxBytes: 1_000_000, maxAgeMs: 1_000 }, () => now)
        onTestFinished(() => cache.close())

        const g1a = textChannelFixture("10", "1", "general")
        const g1b = textChannelFixture("11", "1", "random")
        const g1Thread = threadFixture("101", "10", "1")
        const g2a = textChannelFixture("20", "2", "other")

        const guard1 = cache.begin({ guildId: "1", replace: true })
        cache.complete(guard1, [g1a, g1b])
        cache.end(guard1, true)
        cache.event("threadCreate", { ...g1Thread, isNewlyCreated: true } as never)

        const guard2 = cache.begin({ guildId: "2", replace: true })
        cache.complete(guard2, [g2a])
        cache.end(guard2, true)

        // Miss on unknown guild records a miss
        expect(cache.getGuild("999")).toBeUndefined()
        expect(cache.diagnostics().misses).toBe(1)
        expect(cache.diagnostics().hits).toBe(0)

        // Hit on guild 1 returns only its non-thread channels, records a hit, and promotes LRU above guild 2
        const list1 = cache.getGuild("1")
        expect(list1).toBeDefined()
        expect(Object.isFrozen(list1)).toBe(true)
        expect(list1?.map((channel) => channel.id)).toEqual(["10", "11"])
        expect(cache.diagnostics().hits).toBe(1)

        // Inserting two new channels evicts LRU entries (g1Thread and g2a) while keeping promoted g1a and g1b
        const g3a = textChannelFixture("30", "3", "third")
        const g3b = textChannelFixture("31", "3", "fourth")
        const guard3 = cache.begin({ guildId: "3", replace: true })
        cache.complete(guard3, [g3a, g3b])
        cache.end(guard3, true)
        expect(cache.holds("20")).toBe(false)
        expect(cache.getGuild("1")?.map((channel) => channel.id)).toEqual(["10", "11"])

        // Advancing past maxAgeMs purges atomically and returns undefined with a recorded miss
        now = 2_000
        const missesBefore = cache.diagnostics().misses
        expect(cache.getGuild("1")).toBeUndefined()
        expect(cache.diagnostics().misses).toBe(missesBefore + 1)
    })
})

describe("EventBus O(1) collector checks", () => {
    test("reports message and reaction collector presence without allocating diagnostics snapshots", () => {
        const bus = new EventBus()
        onTestFinished(() => bus.stop())

        expect(bus.hasMessageCollectors()).toBe(false)
        expect(bus.hasReactionCollectors()).toBe(false)
        expect(bus.hasReactionCollectors(true)).toBe(false)

        const stopMsg = bus.listenMessages("chan-1", () => {})
        expect(bus.hasMessageCollectors()).toBe(true)
        stopMsg()
        expect(bus.hasMessageCollectors()).toBe(false)

        const stopAddOnly = bus.listenReactions({ channelId: "chan-1", id: "msg-1" }, () => {}, undefined, false)
        expect(bus.hasReactionCollectors()).toBe(true)
        expect(bus.hasReactionCollectors(true)).toBe(false)

        const stopWithRemovals = bus.listenReactions({ channelId: "chan-1", id: "msg-1" }, () => {}, undefined, true)
        expect(bus.hasReactionCollectors()).toBe(true)
        expect(bus.hasReactionCollectors(true)).toBe(true)

        stopWithRemovals()
        expect(bus.hasReactionCollectors()).toBe(true)
        expect(bus.hasReactionCollectors(true)).toBe(false)

        stopAddOnly()
        expect(bus.hasReactionCollectors()).toBe(false)
        expect(bus.hasReactionCollectors(true)).toBe(false)
    })
})

describe("applyTotalMaxBytes BigInt scaling and snapshot kinds validation", () => {
    test("scales Number.MAX_SAFE_INTEGER-scale cache budgets with exact BigInt division", async () => {
        const bigA = 9_007_199_254_740_991
        const bigB = 4_503_599_627_370_495
        const total = 9_007_199_254_740_990

        const exit = await Effect.runPromiseExit(
            validateConfiguration({
                token: "fixture-only-not-a-credential",
                cache: {
                    guilds: { maxEntries: 1_000, maxBytes: bigA },
                    roles: { maxEntries: 1_000, maxBytes: bigB },
                    totalMaxBytes: total,
                },
            }),
        )
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
            const sum = BigInt(bigA) + BigInt(bigB)
            const distributable = BigInt(total - 2)
            const expectedA = 1 + Number((BigInt(bigA) * distributable) / sum)
            const expectedB = 1 + Number((BigInt(bigB) * distributable) / sum)
            const actualA = exit.value.resourceCache.guilds!.maxBytes
            const actualB = exit.value.resourceCache.roles!.maxBytes
            expect(Number.isSafeInteger(actualA)).toBe(true)
            expect(Number.isSafeInteger(actualB)).toBe(true)
            expect(actualA).toBe(expectedA)
            expect(actualB).toBe(expectedB)
            expect(actualA + actualB).toBeLessThanOrEqual(total)
        }
    })

    test("skips unselected guild resource stores on export and validates snapshot envelopes before stripping kinds on import", async () => {
        let now = 1_000
        const roleDeleteEvents: string[] = []
        const changes = {
            active: true,
            record: (kind: string, op: string, key: string | null) => {
                if (kind === "roles" && op === "delete") roleDeleteEvents.push(key ?? "")
            },
        } as unknown as CacheChangeHub

        const cache = new MessageCache<Message>(
            { maxEntries: 10, maxBytes: 1_000_000, maxAgeMs: null },
            () => undefined,
            () => now,
        )
        const resources = new GuildCache(
            {
                guilds: { maxEntries: 10, maxBytes: 1_000_000, maxAgeMs: null },
                roles: { maxEntries: 10, maxBytes: 1_000_000, maxAgeMs: 500 },
            },
            () => now,
            undefined,
            changes,
        )
        const userCache = new UserCache({}, () => now)
        onTestFinished(() => {
            cache.close()
            resources.close()
            userCache.close()
        })

        cache.observe(messageFixture("500"))
        const gGuard = resources.begin({ selection: { kind: "guilds", guildId: "1" } })
        resources.complete(gGuard, guildFixture("1"))
        resources.end(gGuard, true)
        const rGuard = resources.begin({ selection: { kind: "roles", guildId: "1" }, replace: true })
        resources.complete(rGuard, [roleFixture("1", "30", 1)])
        resources.end(rGuard, true)

        const meta = {
            totalShards: 1,
            shardIds: [0],
            messageFields: null,
            clientFingerprint: "0123456789abcdef0123456789abcdef",
            closingOrClosed: () => false,
            wallNow: () => 50_000,
        }

        // Advance past role TTL, then export only "guilds": unselected "roles" store must NOT be purged
        now = 2_000
        roleDeleteEvents.length = 0

        const guildsOnly = exportClientSnapshot({ cache, resources, channelCache: undefined, userCache }, meta, {
            kinds: ["guilds"],
        })
        expect(Object.keys(guildsOnly.entries)).toEqual(["guilds"])
        expect(guildsOnly.completeRoleGuildIds).toEqual([])
        expect(roleDeleteEvents).toEqual([])

        // Corrupt snapshot envelope (non-array completeRoleGuildIds) must NOT be repaired to [] by kinds filter on load/import
        const corruptEnvelope = {
            ...guildsOnly,
            completeRoleGuildIds: "not-an-array",
        } as unknown as CacheSnapshot

        const scope: CacheSnapshotScope = {
            totalShards: 1,
            shardIds: [0],
            clientFingerprint: meta.clientFingerprint,
        }
        const backingStore: CacheSnapshotStore = {
            load: async () => corruptEnvelope,
            save: async () => {},
        }
        const sync = cacheSnapshotSyncConfiguration({ store: backingStore, kinds: ["guilds"] })
        expect(sync).not.toBeInstanceOf(Error)
        if (sync && !(sync instanceof Error)) {
            const loaded = await sync.store.load(scope)
            const targetResources = new GuildCache(
                { guilds: { maxEntries: 10, maxBytes: 1_000_000, maxAgeMs: null } },
                () => now,
            )
            const targetUsers = new UserCache({}, () => now)
            onTestFinished(() => {
                targetResources.close()
                targetUsers.close()
            })
            const result = importClientSnapshotDetailed(
                { cache: undefined, resources: targetResources, channelCache: undefined, userCache: targetUsers },
                meta,
                loaded,
            )
            expect(result.report.rejected).toBe(true)
            expect(result.report.reason).toContain("completeRoleGuildIds")
        }

        // Direct importClientSnapshotDetailed with meta.kinds also rejects corrupt envelopes before stripping
        const directReject = importClientSnapshotDetailed(
            { cache, resources, channelCache: undefined, userCache },
            { ...meta, kinds: ["guilds"] },
            { ...guildsOnly, completeChannelGuildIds: [123] },
        )
        expect(directReject.report.rejected).toBe(true)
        expect(directReject.report.reason).toContain("completeChannelGuildIds")

        // Valid snapshot imported with meta.kinds: ["guilds"] hydrates only guilds and ignores messages
        const fullValid = exportClientSnapshot({ cache, resources, channelCache: undefined, userCache }, meta)
        const targetMessages = new MessageCache<Message>(
            { maxEntries: 10, maxBytes: 1_000_000, maxAgeMs: null },
            () => undefined,
            () => now,
        )
        const targetGuilds = new GuildCache(
            { guilds: { maxEntries: 10, maxBytes: 1_000_000, maxAgeMs: null } },
            () => now,
        )
        const targetUsers2 = new UserCache({}, () => now)
        onTestFinished(() => {
            targetMessages.close()
            targetGuilds.close()
            targetUsers2.close()
        })
        const filteredImport = importClientSnapshotDetailed(
            { cache: targetMessages, resources: targetGuilds, channelCache: undefined, userCache: targetUsers2 },
            { ...meta, kinds: ["guilds"] },
            fullValid,
        )
        expect(filteredImport.report.rejected).toBe(false)
        expect(filteredImport.report.imported).toBe(1)
        expect(targetGuilds.peek("guilds", "1")?.id).toBe("1")
        expect(targetMessages.peek({ id: "500", channelId: "20" })).toBeUndefined()
    })
})
