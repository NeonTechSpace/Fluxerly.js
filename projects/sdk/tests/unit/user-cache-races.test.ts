import { Cause, Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { afterEach, expect, test, vi } from "vitest"
import type { ResourceCacheSettings } from "../../src/cache.js"
import { createClient as createNativeClient } from "../../src/effect.js"
import { createClient } from "../../src/index.js"
import { UserCache } from "../../src/internal/user-cache.js"
import type { DirectMessageChannel, User } from "../../src/users.js"
import { runWithTestClock } from "../support/clock.js"
import { hostedDiscoveryDocument } from "../support/hosted-discovery.js"
import { expectErr, settle } from "../support/settle.js"

const discoveryUrl = "https://fluxer.com/.well-known/fluxer"

const settings: Required<ResourceCacheSettings> = { maxEntries: 10, maxBytes: 100_000, maxAgeMs: null }

function makeUser(id: string, username = `user-${id}`): User {
    return Object.freeze({
        id,
        username,
        discriminator: "0001",
        displayName: null,
        avatar: null,
        avatarColor: null,
        isBot: false,
        isSystem: false,
        flags: 0,
    })
}

function makeWireUser(id: string, username = `user-${id}`) {
    return {
        id,
        username,
        discriminator: "0001",
        global_name: null,
        avatar: null,
        avatar_color: null,
        bot: false,
        system: false,
        flags: 0,
    }
}

function makeDirectMessage(id: string): DirectMessageChannel {
    return Object.freeze({
        id,
        type: "dm",
        recipients: Object.freeze([makeUser("30")]),
        name: null,
        icon: null,
        ownerId: null,
        nicknames: Object.freeze({}),
        lastMessageId: null,
    })
}

function makeWireDm(id: string) {
    return {
        id,
        type: 1,
        recipients: [makeWireUser("30")],
        name: null,
        icon: null,
        owner_id: null,
        nicks: {},
        last_message_id: null,
    }
}

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

test("transient read failures never wipe valid cached users or directMessages while missing() evicts on 404", () => {
    const cache = new UserCache({ users: settings, directMessages: settings }, () => 100)
    const u1 = makeUser("10")
    const dm1 = makeDirectMessage("20")
    const dm2 = makeDirectMessage("21")

    cache.complete(cache.begin("users", { id: "10" }), [u1])
    cache.complete(cache.begin("directMessages", { replace: true }), [dm1, dm2])

    // Targeted read failure leaves the valid user cached
    const readUser = cache.begin("users", { id: "10" })
    cache.failed(readUser)
    expect(cache.peek("users", "10")).toEqual(u1)

    // Whole-collection replace read failure (fetchAll) leaves all cached directMessages intact
    const readAllDms = cache.begin("directMessages", { replace: true })
    cache.failed(readAllDms)
    expect(cache.peek("directMessages", "20")).toEqual(dm1)
    expect(cache.peek("directMessages", "21")).toEqual(dm2)

    // Confirmed HTTP 404 via missing() evicts only the targeted entry
    const missingRead = cache.begin("users", { id: "10" })
    cache.missing(missingRead)
    expect(missingRead.notFoundHandled).toBe(true)
    expect(cache.peek("users", "10")).toBeUndefined()

    // A pre-gap missing() never evicts a post-gap cached entry
    const beforeGap = cache.begin("directMessages", { id: "20" })
    cache.gap()
    const freshDm = makeDirectMessage("20")
    cache.complete(cache.begin("directMessages", { id: "20" }), [freshDm])
    cache.missing(beforeGap)
    expect(cache.peek("directMessages", "20")).toEqual(freshDm)

    // Mutations still invalidate their target on failed()
    const mut = cache.begin("directMessages", { id: "20", mutation: true })
    cache.failed(mut)
    expect(cache.peek("directMessages", "20")).toBeUndefined()
})

test("concurrent reads never invalidate each other on begin, and one failing read does not block the other", () => {
    const cache = new UserCache({ users: settings, directMessages: settings }, () => 100)
    const u1 = makeUser("30", "fresh-user")
    const dm1 = makeDirectMessage("20")
    const dm2 = makeDirectMessage("21")

    // Two concurrent targeted reads for the same user ID
    const r1 = cache.begin("users", { id: "30" })
    const r2 = cache.begin("users", { id: "30" })
    expect(r1.invalid).toBe(false)
    expect(r2.invalid).toBe(false)

    // First read hits a transient failure: Second read still caches its result
    cache.failed(r1)
    expect(r2.invalid).toBe(false)
    cache.complete(r2, [u1])
    expect(cache.peek("users", "30")).toEqual(u1)

    // Concurrent fetchAll (replace: true) + targeted fetch on directMessages
    const fetchAll = cache.begin("directMessages", { replace: true })
    const fetchOne = cache.begin("directMessages", { id: "20" })
    expect(fetchAll.invalid).toBe(false)
    expect(fetchOne.invalid).toBe(false)

    // Targeted read fails transiently: fetchAll still populates all directMessages
    cache.failed(fetchOne)
    cache.complete(fetchAll, [dm1, dm2])
    expect(cache.peek("directMessages", "20")).toEqual(dm1)
    expect(cache.peek("directMessages", "21")).toEqual(dm2)

    // Conversely, fetchAll failing transiently lets a concurrent targeted read populate
    const fetchAll2 = cache.begin("directMessages", { replace: true })
    const fetchOne2 = cache.begin("directMessages", { id: "22" })
    cache.failed(fetchAll2)
    const dm3 = makeDirectMessage("22")
    cache.complete(fetchOne2, [dm3])
    expect(cache.peek("directMessages", "22")).toEqual(dm3)
})

test("concurrent mutations still invalidate overlapping reads so stale reads cannot repopulate", () => {
    const cache = new UserCache({ users: settings }, () => 100)
    const stale = makeUser("30", "stale")

    const read = cache.begin("users", { id: "30" })
    const write = cache.begin("users", { id: "30", mutation: true })
    expect(read.invalid).toBe(true)

    cache.complete(read, [stale])
    expect(cache.peek("users", "30")).toBeUndefined()
    cache.failed(write)
    expect(cache.peek("users", "30")).toBeUndefined()
})

test("UserCache.peek does not promote LRU recency or increment hits/misses", () => {
    const cache = new UserCache({ users: { maxEntries: 2, maxBytes: 100_000, maxAgeMs: null } }, () => 100)
    const first = makeUser("1")
    const second = makeUser("2")
    const third = makeUser("3")

    cache.complete(cache.begin("users", { id: "1" }), [first])
    cache.complete(cache.begin("users", { id: "2" }), [second])

    // Peek hit and miss leave counters at zero and do not promote "1"
    expect(cache.peek("users", "1")).toEqual(first)
    expect(cache.peek("users", "999")).toBeUndefined()
    expect(cache.diagnostics("users")).toMatchObject({ hits: 0, misses: 0, retainedEntries: 2 })

    // Inserting "3" evicts LRU "1" (proving peek did not promote it)
    cache.complete(cache.begin("users", { id: "3" }), [third])
    expect(cache.peek("users", "1")).toBeUndefined()
    expect(cache.peek("users", "2")).toEqual(second)
    expect(cache.peek("users", "3")).toEqual(third)
})

test("client REST keeps cached users and DMs across 500/429 failures and evicts only on HTTP 404", async () => {
    let userMode: "ok" | "500" | "429" | "404" = "ok"
    let dmMode: "ok" | "500" = "ok"
    vi.stubGlobal("fetch", () => Promise.reject(new Error("Platform fetch must not be used")))
    await using client = createClient({
        token: "fixture-only-not-a-credential",
        cache: { users: true, directMessages: true },
        transport: {
            fetch: async (url) => {
                if (url === discoveryUrl) return Response.json(hostedDiscoveryDocument)
                if (url.endsWith("/users/30") || url.endsWith("/users/31")) {
                    const id = url.endsWith("/users/30") ? "30" : "31"
                    if (userMode === "ok") return Response.json(makeWireUser(id, id === "30" ? "alice" : "bob"))
                    if (userMode === "500") return new Response(JSON.stringify({ message: "boom" }), { status: 500 })
                    if (userMode === "429")
                        return new Response(JSON.stringify({ retry_after: 60, global: false }), {
                            status: 429,
                            headers: { "retry-after": "60", "x-ratelimit-bucket": `users-get-${id}` },
                        })
                    return new Response(JSON.stringify({ code: "UNKNOWN_USER", message: "Unknown User" }), {
                        status: 404,
                    })
                }
                if (url.endsWith("/users/@me/channels")) {
                    if (dmMode === "ok") return Response.json([makeWireDm("20"), makeWireDm("21")])
                    return new Response(JSON.stringify({ message: "boom" }), { status: 500 })
                }
                return new Response(null, { status: 404 })
            },
        },
    })

    // Seed caches with valid reads
    await settle(client.users.fetch("30"))
    await settle(client.users.fetch("31"))
    await settle(client.directMessages.fetchAll())
    expect(client.users.get("30")?.username).toBe("alice")
    expect(client.users.get("31")?.username).toBe("bob")
    expect(client.directMessages.get("20")?.id).toBe("20")
    expect(client.directMessages.get("21")?.id).toBe("21")

    // HTTP 500 on user read does NOT wipe valid cached user
    userMode = "500"
    const serverFail = await expectErr(client.users.fetch("30", { timeoutMs: 2_000 }))
    expect(serverFail).toMatchObject({ status: 500 })
    expect(client.users.get("30")?.username).toBe("alice")

    // HTTP 429 exceeding deadline does NOT wipe valid cached user
    userMode = "429"
    const rateLimited = await expectErr(client.users.fetch("30", { timeoutMs: 200 }))
    expect(rateLimited).toMatchObject({ reason: "rateLimit" })
    expect(client.users.get("30")?.username).toBe("alice")

    // HTTP 500 on directMessages.fetchAll() does NOT wipe cached DMs
    dmMode = "500"
    const dmFail = await expectErr(client.directMessages.fetchAll({ timeoutMs: 2_000 }))
    expect(dmFail).toMatchObject({ status: 500 })
    expect(client.directMessages.get("20")?.id).toBe("20")
    expect(client.directMessages.get("21")?.id).toBe("21")

    // HTTP 404 on user read DOES evict cached user via missing()
    userMode = "404"
    const missing = await expectErr(client.users.fetch("31"))
    expect(missing).toMatchObject({ reason: "notFound" })
    expect(client.users.get("31")).toBeUndefined()
    // User "30" stays intact
    expect(client.users.get("30")?.username).toBe("alice")
})

test("UserCache.missing ignores invalidated 404 guards and importEntries rejects mismatched keys", () => {
    const cache = new UserCache({ users: settings, directMessages: settings }, () => 100)
    const olderRead = cache.begin("users", { id: "30" })
    const mutation = cache.begin("users", { id: "30", mutation: true })
    expect(olderRead.invalid).toBe(true)

    const freshUser = makeUser("30", "fresh")
    cache.complete(mutation, [freshUser])
    expect(cache.peek("users", "30")).toEqual(freshUser)

    // Stale invalidated 404 must NOT evict the newer cached user
    cache.missing(olderRead)
    expect(cache.peek("users", "30")).toEqual(freshUser)

    // importEntries skips mismatched entry.key !== entry.value.id without storing or polluting liveTouched
    const mismatchResult = cache.importEntries(
        "users",
        [{ key: "99", value: makeUser("100", "spoof"), expiresAt: null }],
        { wallNow: 100 },
    )
    expect(mismatchResult).toEqual({ imported: 0, skipped: 1 })
    expect(cache.peek("users", "99")).toBeUndefined()
    expect(cache.peek("users", "100")).toBeUndefined()
    cache.close()
})

test("users.getOrFetch(@me), messages.getOrFetch error operation, directMessages.open failure and long timeoutMs work cleanly", async () => {
    let meCalls = 0
    let slowUserCalls = 0
    vi.stubGlobal("fetch", () => Promise.reject(new Error("Platform fetch must not be used")))
    await using client = createClient({
        token: "fixture-only-not-a-credential",
        cache: { users: true, directMessages: true, messages: true },
        rest: { defaultTimeoutMs: 60 },
        transport: {
            fetch: async (url, init) => {
                if (url === discoveryUrl) return Response.json(hostedDiscoveryDocument)
                if (url.endsWith("/users/@me")) {
                    meCalls += 1
                    await new Promise((resolve) => setTimeout(resolve, 15))
                    return Response.json(makeWireUser("500", "self-bot"))
                }
                if (url.endsWith("/channels/20/messages/999")) {
                    return new Response(JSON.stringify({ message: "Unknown Message" }), { status: 404 })
                }
                if (url.endsWith("/users/@me/channels") && (init?.method ?? "GET") === "GET") {
                    return Response.json([makeWireDm("20")])
                }
                if (url.endsWith("/users/@me/channels") && init?.method === "POST") {
                    return new Response(JSON.stringify({ message: "Cannot send messages to this user" }), {
                        status: 403,
                    })
                }
                if (url.endsWith("/users/777")) {
                    slowUserCalls += 1
                    await new Promise((resolve) => setTimeout(resolve, 110))
                    return Response.json(makeWireUser("777", "slow-user"))
                }
                return new Response(null, { status: 404 })
            },
        },
    })

    // 1. Concurrent users.getOrFetch("@me") coalesces onto one REST request, caches under "500" and reuses cache next time
    const [meA, meB] = await Promise.all([
        settle(client.users.getOrFetch("@me")),
        settle(client.users.getOrFetch("@me")),
    ])
    expect(meA.id).toBe("500")
    expect(meB.id).toBe("500")
    expect(meCalls).toBe(1)
    const meCached = await settle(client.users.getOrFetch("@me"))
    expect(meCached.id).toBe("500")
    expect(meCalls).toBe(1)

    // 2. messages.getOrFetch remote failure reports operation "messages.getOrFetch"
    const msgErr = await expectErr(client.messages.getOrFetch({ channelId: "20", id: "999" }))
    expect(msgErr).toMatchObject({
        _tag: "MessageOperationError",
        operation: "messages.getOrFetch",
        reason: "notFound",
    })

    // 3. Failed directMessages.open preserves existing cached directMessages
    await settle(client.directMessages.fetchAll())
    expect(client.directMessages.get("20")?.id).toBe("20")
    const openErr = await expectErr(client.directMessages.open("888"))
    expect(openErr).toMatchObject({ status: 403 })
    expect(client.directMessages.get("20")?.id).toBe("20")

    // 4. Caller timeoutMs longer than rest.defaultTimeoutMs is not prematurely capped in getOrFetch
    const slow = await settle(client.users.getOrFetch("777", { timeoutMs: 500 }))
    expect(slow.username).toBe("slow-user")
    expect(slowUserCalls).toBe(1)
})

test("pre-dispatch notDispatched directMessages.open failures preserve cached directMessages while network failures still clear", async () => {
    let openBehavior: "rateLimit" | "network" = "rateLimit"
    let hangGate = Promise.withResolvers<void>()
    vi.stubGlobal("fetch", () => Promise.reject(new Error("Platform fetch must not be used")))
    await using client = createClient({
        token: "fixture-only-not-a-credential",
        cache: { directMessages: true },
        rest: { concurrency: 1, maxQueued: 1 },
        logging: { level: "silent" },
        transport: {
            fetch: async (url, init) => {
                if (url === discoveryUrl) return Response.json(hostedDiscoveryDocument)
                if (url.endsWith("/users/@me/channels") && (init?.method ?? "GET") === "GET")
                    return Response.json([makeWireDm("20")])
                if (url.endsWith("/users/90")) {
                    await hangGate.promise
                    return Response.json(makeWireUser("90"))
                }
                if (url.endsWith("/users/@me/channels") && init?.method === "POST") {
                    if (openBehavior === "rateLimit")
                        return new Response(JSON.stringify({ retry_after: 0.15, global: false }), {
                            status: 429,
                            headers: { "retry-after": "0.15", "x-ratelimit-bucket": "dm-open-bucket" },
                        })
                    throw new Error("fixture network reset")
                }
                return new Response(null, { status: 404 })
            },
        },
    })

    await settle(client.directMessages.fetchAll())
    expect(client.directMessages.get("20")?.id).toBe("20")

    // 1. Queue-full busy failure (notDispatched) leaves cached DMs intact
    const blocker1 = client.users.fetch("90", { timeoutMs: 2_000 })
    const blocker2 = client.users.fetch("90", { timeoutMs: 2_000 })
    const busy = await expectErr(client.directMessages.open("803", { timeoutMs: 500 }))
    expect(busy).toMatchObject({ reason: "busy", outcome: "notDispatched" })
    expect(client.directMessages.get("20")?.id).toBe("20")
    hangGate.resolve()
    await Promise.allSettled([blocker1, blocker2])

    // 2. Pre-dispatch timeout while waiting in queue (notDispatched) leaves cached DMs intact
    hangGate = Promise.withResolvers<void>()
    const queueBlocker = client.users.fetch("90", { timeoutMs: 2_000 })
    const queuedTimeout = await expectErr(client.directMessages.open("805", { timeoutMs: 40 }))
    expect(queuedTimeout).toMatchObject({ reason: "timeout", outcome: "notDispatched" })
    expect(client.directMessages.get("20")?.id).toBe("20")
    hangGate.resolve()
    await Promise.allSettled([queueBlocker])

    // 3. 429 rateLimit exceeding deadline leaves cached DMs intact
    openBehavior = "rateLimit"
    const rateLimited = await expectErr(client.directMessages.open("801", { timeoutMs: 50 }))
    expect(rateLimited).toMatchObject({ reason: "rateLimit" })
    expect(client.directMessages.get("20")?.id).toBe("20")

    // 4. Subsequent call during the active rate-limit hold fails before dispatch -> still preserves cached DMs
    const heldRateLimit = await expectErr(client.directMessages.open("802", { timeoutMs: 50 }))
    expect(heldRateLimit).toMatchObject({ reason: "rateLimit", outcome: "notDispatched" })
    expect(client.directMessages.get("20")?.id).toBe("20")

    // 5. Once the short 150 ms rate-limit expires, an ambiguous network error during open still clears the DM cache
    await new Promise((resolve) => setTimeout(resolve, 180))
    openBehavior = "network"
    const netFail = await expectErr(client.directMessages.open("804", { timeoutMs: 500 }))
    expect(netFail).toMatchObject({ reason: "network" })
    expect(client.directMessages.get("20")).toBeUndefined()
})

test("#coalesceRead retries once with remaining budget on same-turn lazy-fiber timeout and older in-flight timeout", async () => {
    let sameTurnAttempts = 0
    let olderAttempts = 0
    vi.stubGlobal("fetch", () => Promise.reject(new Error("Platform fetch must not be used")))
    await using client = createClient({
        token: "fixture-only-not-a-credential",
        cache: { users: true },
        rest: { defaultTimeoutMs: 80 },
        transport: {
            fetch: async (url, init) => {
                if (url === discoveryUrl) return Response.json(hostedDiscoveryDocument)
                if (url.endsWith("/users/800")) {
                    sameTurnAttempts += 1
                    const delay = sameTurnAttempts === 1 ? 500 : 20
                    await new Promise<void>((resolve, reject) => {
                        const timer = setTimeout(resolve, delay)
                        init?.signal?.addEventListener(
                            "abort",
                            () => {
                                clearTimeout(timer)
                                reject(new DOMException("aborted", "AbortError"))
                            },
                            { once: true },
                        )
                    })
                    return Response.json(makeWireUser("800", `attempt-${sameTurnAttempts}`))
                }
                if (url.endsWith("/users/801")) {
                    olderAttempts += 1
                    const delay = olderAttempts === 1 ? 500 : 15
                    await new Promise<void>((resolve, reject) => {
                        const timer = setTimeout(resolve, delay)
                        init?.signal?.addEventListener(
                            "abort",
                            () => {
                                clearTimeout(timer)
                                reject(new DOMException("aborted", "AbortError"))
                            },
                            { once: true },
                        )
                    })
                    return Response.json(makeWireUser("801", `older-${olderAttempts}`))
                }
                return new Response(null, { status: 404 })
            },
        },
    })

    // Case 1: Same-turn Promise.all where short defaultTimeoutMs starts first and longer caller joins before fiber runs
    const [shortResult, longResult] = await Promise.all([
        client.users.getOrFetch("800"),
        client.users.getOrFetch("800", { timeoutMs: 400 }),
    ])
    expect(shortResult.isErr()).toBe(true)
    if (shortResult.isErr()) expect(shortResult.error).toMatchObject({ reason: "timeout" })
    expect(longResult.isOk()).toBe(true)
    if (longResult.isOk()) expect(longResult.value.username).toBe("attempt-2")
    expect(sameTurnAttempts).toBe(2)

    // Case 2: Second caller with default timeout joins an older in-flight read halfway through and retries with remaining budget
    const first = client.users.getOrFetch("801")
    await new Promise((resolve) => setTimeout(resolve, 45))
    const lateJoiner = client.users.getOrFetch("801")
    const [firstResult, lateResult] = await Promise.all([first, lateJoiner])
    expect(firstResult.isErr()).toBe(true)
    if (firstResult.isErr()) expect(firstResult.error).toMatchObject({ reason: "timeout" })
    expect(lateResult.isOk()).toBe(true)
    if (lateResult.isOk()) expect(lateResult.value.username).toBe("older-2")
    expect(olderAttempts).toBe(2)
})

test("#coalesceRead bounds joined and retried default-timeout callers while preserving standalone REST unknown timeout", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new Error("Platform fetch must not be used")))

    // 1. Default-timeout Caller 2 joining Caller 1's longer timeoutMs flight times out at defaultTimeoutMs while Caller 1 succeeds
    await runWithTestClock(
        Effect.scoped(
            Effect.gen(function* () {
                let calls = 0
                const started = Promise.withResolvers<void>()
                const release = Promise.withResolvers<void>()
                const client = yield* createNativeClient({
                    token: "fixture-only-not-a-credential",
                    cache: { users: true },
                    rest: { defaultTimeoutMs: 100 },
                    transport: {
                        fetch: async (url, init) => {
                            if (url === discoveryUrl) return Response.json(hostedDiscoveryDocument)
                            if (url.endsWith("/users/901")) {
                                calls += 1
                                started.resolve()
                                await new Promise<void>((resolve, reject) => {
                                    release.promise.then(resolve, reject)
                                    init?.signal?.addEventListener(
                                        "abort",
                                        () => reject(new DOMException("aborted", "AbortError")),
                                        { once: true },
                                    )
                                })
                                return Response.json(makeWireUser("901", "long-flight-user"))
                            }
                            return new Response(null, { status: 404 })
                        },
                    },
                })

                const longCaller = yield* Effect.forkChild(client.users.getOrFetch("901", { timeoutMs: 500 }))
                yield* Effect.promise(() => started.promise)
                const defaultCaller = yield* Effect.forkChild(client.users.getOrFetch("901"))
                yield* Effect.yieldNow

                // Advance to defaultTimeoutMs (100 ms): Joined default caller times out while long caller stays in flight
                yield* TestClock.adjust("100 millis")
                const defaultExit = yield* Fiber.await(defaultCaller)
                expect(Exit.isFailure(defaultExit)).toBe(true)
                if (Exit.isFailure(defaultExit)) {
                    expect(Cause.squash(defaultExit.cause)).toMatchObject({
                        _tag: "UserOperationError",
                        operation: "users.getOrFetch",
                        reason: "timeout",
                        outcome: "notDispatched",
                    })
                }
                expect(longCaller.pollUnsafe()).toBeUndefined()

                // Release the shared request at t = 250 ms: Long caller succeeds on the same single flight
                yield* TestClock.adjust("150 millis")
                release.resolve()
                const longUser = yield* Fiber.join(longCaller)
                expect(longUser.username).toBe("long-flight-user")
                expect(calls).toBe(1)
            }),
        ),
    )

    // 2. Joined default-timeout caller never overruns defaultTimeoutMs on a retry flight (3 callers at t=0, t=20, t=80)
    await runWithTestClock(
        Effect.scoped(
            Effect.gen(function* () {
                let attempts = 0
                const attempt1Started = Promise.withResolvers<void>()
                const attempt2Started = Promise.withResolvers<void>()
                const attempt2Release = Promise.withResolvers<void>()
                const client = yield* createNativeClient({
                    token: "fixture-only-not-a-credential",
                    cache: { users: true },
                    rest: { defaultTimeoutMs: 100 },
                    transport: {
                        fetch: async (url, init) => {
                            if (url === discoveryUrl) return Response.json(hostedDiscoveryDocument)
                            if (url.endsWith("/users/902")) {
                                attempts += 1
                                const current = attempts
                                if (current === 1) attempt1Started.resolve()
                                if (current === 2) attempt2Started.resolve()
                                await new Promise<void>((resolve, reject) => {
                                    if (current === 2) attempt2Release.promise.then(resolve, reject)
                                    init?.signal?.addEventListener(
                                        "abort",
                                        () => reject(new DOMException("aborted", "AbortError")),
                                        { once: true },
                                    )
                                })
                                return Response.json(makeWireUser("902", `retry-${current}`))
                            }
                            return new Response(null, { status: 404 })
                        },
                    },
                })

                // C1 starts at t=0 (deadline 100), C2 joins at t=20 (deadline 120), C3 joins at t=80 (deadline 180)
                const c1 = yield* Effect.forkChild(client.users.getOrFetch("902"))
                yield* Effect.promise(() => attempt1Started.promise)

                yield* TestClock.adjust("20 millis")
                const c2 = yield* Effect.forkChild(client.users.getOrFetch("902"))
                yield* Effect.yieldNow

                yield* TestClock.adjust("60 millis")
                const c3 = yield* Effect.forkChild(client.users.getOrFetch("902"))
                yield* Effect.yieldNow

                // At t=100, flight 1 times out -> C1 fails with REST unknown timeout, C2/C3 enter retry
                yield* TestClock.adjust("20 millis")
                const c1Exit = yield* Fiber.await(c1)
                expect(Exit.isFailure(c1Exit)).toBe(true)
                if (Exit.isFailure(c1Exit)) {
                    expect(Cause.squash(c1Exit.cause)).toMatchObject({
                        reason: "timeout",
                        outcome: "unknown",
                    })
                }
                yield* Effect.promise(() => attempt2Started.promise)

                // At t=120 (100 ms after C2 started), C2 MUST have timed out rather than waiting until t=180
                yield* TestClock.adjust("20 millis")
                const c2Exit = yield* Fiber.await(c2)
                expect(Exit.isFailure(c2Exit)).toBe(true)
                if (Exit.isFailure(c2Exit)) {
                    expect(Cause.squash(c2Exit.cause)).toMatchObject({
                        reason: "timeout",
                    })
                }
                attempt2Release.resolve()
                yield* TestClock.adjust("60 millis")
                yield* Fiber.await(c3)
                expect(attempts).toBe(2)
            }),
        ),
    )

    // 2b. Default-timeout C2 joining a retry flight started by an earlier longer caller still times out at C2's deadline
    await runWithTestClock(
        Effect.scoped(
            Effect.gen(function* () {
                let attempts = 0
                const attempt1Started = Promise.withResolvers<void>()
                const attempt2Started = Promise.withResolvers<void>()
                const attempt2Release = Promise.withResolvers<void>()
                const client = yield* createNativeClient({
                    token: "fixture-only-not-a-credential",
                    cache: { users: true },
                    rest: { defaultTimeoutMs: 100 },
                    transport: {
                        fetch: async (url, init) => {
                            if (url === discoveryUrl) return Response.json(hostedDiscoveryDocument)
                            if (url.endsWith("/users/903")) {
                                attempts += 1
                                const current = attempts
                                if (current === 1) attempt1Started.resolve()
                                if (current === 2) attempt2Started.resolve()
                                await new Promise<void>((resolve, reject) => {
                                    if (current === 2) attempt2Release.promise.then(resolve, reject)
                                    init?.signal?.addEventListener(
                                        "abort",
                                        () => reject(new DOMException("aborted", "AbortError")),
                                        { once: true },
                                    )
                                })
                                return Response.json(makeWireUser("903", `retry-long-${current}`))
                            }
                            return new Response(null, { status: 404 })
                        },
                    },
                })

                const c1 = yield* Effect.forkChild(client.users.getOrFetch("903"))
                yield* Effect.promise(() => attempt1Started.promise)

                // Long caller joins at t=10 (before default C2 at t=20) so it starts the retry flight first at t=100
                yield* TestClock.adjust("10 millis")
                const longCaller = yield* Effect.forkChild(client.users.getOrFetch("903", { timeoutMs: 250 }))
                yield* Effect.yieldNow

                yield* TestClock.adjust("10 millis")
                const c2 = yield* Effect.forkChild(client.users.getOrFetch("903"))
                yield* Effect.yieldNow

                // At t=100, flight 1 times out; longCaller starts flight 2 (remaining 160 ms) and C2 joins flight 2
                yield* TestClock.adjust("80 millis")
                yield* Fiber.await(c1)
                yield* Effect.promise(() => attempt2Started.promise)

                // At t=120 (100 ms after C2 started), C2 times out while longCaller's retry flight continues and succeeds
                yield* TestClock.adjust("20 millis")
                const c2Exit = yield* Fiber.await(c2)
                expect(Exit.isFailure(c2Exit)).toBe(true)
                if (Exit.isFailure(c2Exit)) {
                    expect(Cause.squash(c2Exit.cause)).toMatchObject({ reason: "timeout" })
                }
                expect(longCaller.pollUnsafe()).toBeUndefined()

                yield* TestClock.adjust("30 millis")
                attempt2Release.resolve()
                const longUser = yield* Fiber.join(longCaller)
                expect(longUser.username).toBe("retry-long-2")
                expect(attempts).toBe(2)
            }),
        ),
    )

    // 3. Standalone default-timeout read still lets REST enforce defaultTimeoutMs and reports outcome "unknown" when dispatched
    await runWithTestClock(
        Effect.scoped(
            Effect.gen(function* () {
                const started = Promise.withResolvers<void>()
                const client = yield* createNativeClient({
                    token: "fixture-only-not-a-credential",
                    cache: { users: true },
                    rest: { defaultTimeoutMs: 100 },
                    transport: {
                        fetch: async (url, init) => {
                            if (url === discoveryUrl) return Response.json(hostedDiscoveryDocument)
                            if (url.endsWith("/users/904")) {
                                started.resolve()
                                await new Promise<void>((_resolve, reject) => {
                                    init?.signal?.addEventListener(
                                        "abort",
                                        () => reject(new DOMException("aborted", "AbortError")),
                                        { once: true },
                                    )
                                })
                            }
                            return new Response(null, { status: 404 })
                        },
                    },
                })

                const standalone = yield* Effect.forkChild(client.users.getOrFetch("904"))
                yield* Effect.promise(() => started.promise)
                yield* TestClock.adjust("100 millis")
                const exit = yield* Fiber.await(standalone)
                expect(Exit.isFailure(exit)).toBe(true)
                if (Exit.isFailure(exit)) {
                    expect(Cause.squash(exit.cause)).toMatchObject({
                        _tag: "UserOperationError",
                        operation: "users.getOrFetch",
                        reason: "timeout",
                        outcome: "unknown",
                    })
                }
            }),
        ),
    )
})
