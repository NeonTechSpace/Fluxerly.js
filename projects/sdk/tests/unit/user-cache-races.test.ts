import { Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { afterEach, expect, test, vi } from "vitest"
import type { ResourceCacheSettings } from "../../src/cache.js"
import { createClient as createNativeClient } from "../../src/effect.js"
import { createClient } from "../../src/index.js"
import { UserCache } from "../../src/internal/user-cache.js"
import type { DirectMessageChannel, User } from "../../src/users.js"
import { driveSdkTime, fakeHostTime, hostTurnsUntil, sdkClock } from "../support/client-clock.js"
import { runWithTestClock } from "../support/clock.js"
import { hostedDiscoveryDocument } from "../support/hosted-discovery.js"
import { expectErr, settle, typedFailure } from "../support/settle.js"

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
    vi.useRealTimers()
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
    const clock = sdkClock()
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
    const serverFail = await driveSdkTime(clock, expectErr(client.users.fetch("30", { timeoutMs: 2_000 })))
    expect(serverFail).toMatchObject({ status: 500 })
    expect(client.users.get("30")?.username).toBe("alice")

    // HTTP 429 exceeding deadline does NOT wipe valid cached user
    userMode = "429"
    const rateLimited = await expectErr(client.users.fetch("30", { timeoutMs: 200 }))
    expect(rateLimited).toMatchObject({ reason: "rateLimit" })
    expect(client.users.get("30")?.username).toBe("alice")

    // HTTP 500 on directMessages.fetchAll() does NOT wipe cached DMs
    dmMode = "500"
    const dmFail = await driveSdkTime(clock, expectErr(client.directMessages.fetchAll({ timeoutMs: 2_000 })))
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
    fakeHostTime()
    const selfResponse = Promise.withResolvers<void>()
    const slowResponse = Promise.withResolvers<void>()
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
                    await selfResponse.promise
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
                    await slowResponse.promise
                    return Response.json(makeWireUser("777", "slow-user"))
                }
                return new Response(null, { status: 404 })
            },
        },
    })

    // 1. Concurrent users.getOrFetch("@me") coalesces onto one REST request, caches under "500" and reuses cache next time
    const pending = Promise.all([settle(client.users.getOrFetch("@me")), settle(client.users.getOrFetch("@me"))])
    await hostTurnsUntil(() => meCalls > 0)
    expect(client.users.get("500")).toBeUndefined()
    selfResponse.resolve()
    const [meA, meB] = await pending
    expect(meA.id).toBe("500")
    expect(meB.id).toBe("500")
    expect(client.users.get("500")).toEqual(meA)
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
    const slowRead = client.users.getOrFetch("777", { timeoutMs: 500 })
    await hostTurnsUntil(() => slowUserCalls > 0)
    await vi.advanceTimersByTimeAsync(110)
    slowResponse.resolve()
    const slow = await settle(slowRead)
    expect(slow.username).toBe("slow-user")
    expect(slowUserCalls).toBe(1)
})

test("pre-dispatch notDispatched directMessages.open failures preserve cached directMessages while network failures still clear", async () => {
    fakeHostTime()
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
    await Promise.all([settle(blocker1), settle(blocker2)])

    // 2. Pre-dispatch timeout while waiting in queue (notDispatched) leaves cached DMs intact
    hangGate = Promise.withResolvers<void>()
    const queueBlocker = client.users.fetch("90", { timeoutMs: 2_000 })
    const queued = client.directMessages.open("805", { timeoutMs: 40 })
    await vi.advanceTimersByTimeAsync(40)
    const queuedTimeout = await expectErr(queued)
    expect(queuedTimeout).toMatchObject({ reason: "timeout", outcome: "notDispatched" })
    expect(client.directMessages.get("20")?.id).toBe("20")
    hangGate.resolve()
    await settle(queueBlocker)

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
    await vi.advanceTimersByTimeAsync(150)
    openBehavior = "network"
    const netFail = await expectErr(client.directMessages.open("804", { timeoutMs: 500 }))
    expect(netFail).toMatchObject({ reason: "network" })
    expect(client.directMessages.get("20")).toBeUndefined()
})

// Each read stays in flight until the test responds or the SDK aborts it at its deadline
function heldUserReads(id: string, defaultTimeoutMs = 100) {
    vi.stubGlobal("fetch", () => Promise.reject(new Error("Platform fetch must not be used")))
    const started = Promise.withResolvers<AbortSignal>()
    const retried = Promise.withResolvers<AbortSignal>()
    const response = Promise.withResolvers<void>()
    let attempts = 0
    const fetch = async (url: string, init: RequestInit) => {
        if (url === discoveryUrl) return Response.json(hostedDiscoveryDocument)
        if (!url.endsWith(`/users/${id}`)) return new Response(null, { status: 404 })
        const attempt = ++attempts
        const signal = init.signal!
        const request = attempt === 1 ? started : retried
        request.resolve(signal)
        await new Promise<void>((resolve, reject) => {
            response.promise.then(resolve, reject)
            signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true })
        })
        return Response.json(makeWireUser(id, `attempt-${attempt}`))
    }

    return {
        options: {
            token: "fixture-only-not-a-credential",
            cache: { users: true },
            rest: { defaultTimeoutMs },
            transport: { fetch },
        },
        started: started.promise,
        retried: retried.promise,
        respond: response.resolve,
        attempts: () => attempts,
    }
}

test.each([
    { joinMs: 0, timeoutMs: 400, retryMs: 20 },
    { joinMs: 45, timeoutMs: undefined, retryMs: 15 },
])(
    "users.getOrFetch retries once for a caller joining at $joinMs ms with time left",
    async ({ joinMs, timeoutMs, retryMs }) => {
        fakeHostTime()
        const read = heldUserReads("800", 80)
        await using client = createClient(read.options)

        // A longer caller joins in the same turn, or another default caller joins partway through the read
        const first = client.users.getOrFetch("800")
        if (joinMs > 0) {
            await read.started
            await vi.advanceTimersByTimeAsync(joinMs)
        }
        const joined = client.users.getOrFetch("800", timeoutMs === undefined ? undefined : { timeoutMs })
        const signal = await read.started
        await vi.advanceTimersByTimeAsync(79 - joinMs)
        expect(read.attempts()).toBe(1)
        expect(signal.aborted).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        expect(await expectErr(first)).toMatchObject({ reason: "timeout", outcome: "unknown" })
        expect(signal.aborted).toBe(true)
        await read.retried
        await vi.advanceTimersByTimeAsync(retryMs)
        read.respond()
        expect((await settle(joined)).username).toBe("attempt-2")
        expect(read.attempts()).toBe(2)
    },
)

function expectUserTimeout(exit: Exit.Exit<unknown, unknown>, outcome?: "unknown" | "notDispatched") {
    if (Exit.isSuccess(exit)) expect.fail("Expected users.getOrFetch to time out")
    expect(typedFailure(exit.cause)).toMatchObject({
        _tag: "UserOperationError",
        operation: "users.getOrFetch",
        reason: "timeout",
        ...(outcome && { outcome }),
    })
}

test("a default caller timing out leaves the longer shared user read running", async () => {
    const read = heldUserReads("901")
    await runWithTestClock(
        Effect.scoped(
            Effect.gen(function* () {
                const client = yield* createNativeClient(read.options)
                const longCaller = yield* Effect.forkChild(client.users.getOrFetch("901", { timeoutMs: 500 }))
                const signal = yield* Effect.promise(() => read.started)
                const defaultCaller = yield* Effect.forkChild(client.users.getOrFetch("901"))
                yield* Effect.yieldNow

                yield* TestClock.adjust("100 millis")
                expectUserTimeout(yield* Fiber.await(defaultCaller), "notDispatched")
                expect(longCaller.pollUnsafe()).toBeUndefined()
                expect(signal.aborted).toBe(false)

                yield* TestClock.adjust("150 millis")
                read.respond()
                expect((yield* Fiber.join(longCaller)).username).toBe("attempt-1")
                expect(read.attempts()).toBe(1)
            }),
        ),
    )
})

test("the middle caller in a three-way user read times out at its own deadline on retry", async () => {
    const read = heldUserReads("902")
    await runWithTestClock(
        Effect.scoped(
            Effect.gen(function* () {
                const client = yield* createNativeClient(read.options)
                // Callers start at 0, 20 and 80 ms, so their deadlines are 100, 120 and 180 ms
                const first = yield* Effect.forkChild(client.users.getOrFetch("902"))
                yield* Effect.promise(() => read.started)
                yield* TestClock.adjust("20 millis")
                const second = yield* Effect.forkChild(client.users.getOrFetch("902"))
                yield* Effect.yieldNow
                yield* TestClock.adjust("60 millis")
                const third = yield* Effect.forkChild(client.users.getOrFetch("902"))
                yield* Effect.yieldNow

                yield* TestClock.adjust("20 millis")
                expectUserTimeout(yield* Fiber.await(first), "unknown")
                yield* Effect.promise(() => read.retried)
                yield* TestClock.adjust("19 millis")
                expect(second.pollUnsafe()).toBeUndefined()
                expect(third.pollUnsafe()).toBeUndefined()
                yield* TestClock.adjust("1 millis")
                expectUserTimeout(yield* Fiber.await(second))
                // Leave the retry unanswered through the last caller's deadline
                yield* TestClock.adjust("60 millis")
                expectUserTimeout(yield* Fiber.await(third))
                expect(read.attempts()).toBe(2)
            }),
        ),
    )
})

test("a caller joining a longer user retry still times out at its own deadline", async () => {
    const read = heldUserReads("903")
    await runWithTestClock(
        Effect.scoped(
            Effect.gen(function* () {
                const client = yield* createNativeClient(read.options)
                const first = yield* Effect.forkChild(client.users.getOrFetch("903"))
                yield* Effect.promise(() => read.started)
                // The longer caller joins first, so it starts the retry at 100 ms
                yield* TestClock.adjust("10 millis")
                const longCaller = yield* Effect.forkChild(client.users.getOrFetch("903", { timeoutMs: 250 }))
                yield* Effect.yieldNow
                yield* TestClock.adjust("10 millis")
                const joined = yield* Effect.forkChild(client.users.getOrFetch("903"))
                yield* Effect.yieldNow

                yield* TestClock.adjust("80 millis")
                expectUserTimeout(yield* Fiber.await(first), "unknown")
                const retry = yield* Effect.promise(() => read.retried)
                yield* TestClock.adjust("19 millis")
                expect(joined.pollUnsafe()).toBeUndefined()
                yield* TestClock.adjust("1 millis")
                expectUserTimeout(yield* Fiber.await(joined), "notDispatched")
                expect(longCaller.pollUnsafe()).toBeUndefined()
                expect(retry.aborted).toBe(false)

                yield* TestClock.adjust("30 millis")
                read.respond()
                expect((yield* Fiber.join(longCaller)).username).toBe("attempt-2")
                expect(read.attempts()).toBe(2)
            }),
        ),
    )
})

test("a dispatched standalone user read reports an unknown outcome at its default deadline", async () => {
    const read = heldUserReads("904")
    await runWithTestClock(
        Effect.scoped(
            Effect.gen(function* () {
                const client = yield* createNativeClient(read.options)
                const standalone = yield* Effect.forkChild(client.users.getOrFetch("904"))
                const signal = yield* Effect.promise(() => read.started)
                yield* TestClock.adjust("100 millis")
                expectUserTimeout(yield* Fiber.await(standalone), "unknown")
                expect(signal.aborted).toBe(true)
                expect(read.attempts()).toBe(1)
            }),
        ),
    )
})
