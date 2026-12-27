import { createHash } from "node:crypto"
import { Effect, Exit, Scope } from "effect"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import { createClient } from "../../src/index.js"
import { createClient as createNative } from "../../src/effect.js"
import type { RateLimitCoordinator } from "../../src/rate-limit-coordinator.js"
import { createTestClient as createDefaultTestClient } from "../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../src/effect-testing.js"
import { stubFetchWithHostedDiscovery } from "../support/hosted-discovery.js"
import { RateLimits, rateRoute } from "../../src/internal/rate-limits.js"
import { modes, type Mode } from "../support/both-apis.js"
import { fakeHostTime, hostTurnsUntil, outcome } from "../support/client-clock.js"

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.useRealTimers()
})

async function setup(mode: Mode, coordinator?: RateLimitCoordinator) {
    fakeHostTime()
    const scope = Scope.makeUnsafe()
    const options = {
        token: "fixture-only-not-a-credential",
        ...(coordinator ? { rest: { rateLimitCoordinator: coordinator } } : {}),
    }
    const client =
        mode === "default"
            ? createClient(options)
            : await Effect.runPromise(createNative(options).pipe(Scope.provide(scope)))
    onTestFinished(async () => {
        await outcome(client.shutdown())
        await Effect.runPromise(Scope.close(scope, Exit.void))
    })
    return client
}

function limited(template: string, remaining: number, options: { limit?: number; resetAfter?: number } = {}) {
    return new Response(null, {
        status: 204,
        headers: {
            "x-ratelimit-bucket": createHash("sha256").update(template).digest("hex").slice(0, 16),
            "x-ratelimit-remaining": String(remaining),
            "x-ratelimit-reset-after": String(options.resetAfter ?? 1),
            ...(options.limit === undefined ? {} : { "x-ratelimit-limit": String(options.limit) }),
        },
    })
}

/** Fluxer's channel:message:create bucket, which allows 20 per 10 seconds and refills all the time */
function fluxerCreateBucket() {
    let level = 0
    let updated = performance.now()
    let refused = 0
    return {
        refused: () => refused,
        take: () => {
            level = Math.max(0, level - (performance.now() - updated) / 500)
            updated = performance.now()
            if (level + 1 > 20) refused++
            else level++
            return limited("channel:message:create::channel_id", Math.floor(20 - level), {
                limit: 20,
                resetAfter: level / 2,
            })
        },
    }
}

for (const mode of modes) {
    test(`${mode}: coordinator waits spend no local capacity and do not extend to the full reset`, async () => {
        let grants = 0
        let calls = 0
        const client = await setup(mode, {
            acquire: async () => ({ delayMs: ++grants === 2 ? 100 : 0, scope: "bucket" }),
            report: async () => {},
        })
        stubFetchWithHostedDiscovery(async () => {
            calls++
            return limited("channel:messages:read::channel_id", 4 - calls, { limit: 5, resetAfter: 10 })
        })
        const read = () =>
            outcome(client.rest.request({ method: "GET", path: "/channels/20/messages", timeoutMs: 500 }))
        expect(await read()).toHaveProperty("value")
        const second = read()
        await vi.advanceTimersByTimeAsync(99)
        expect(calls).toBe(1)
        await vi.advanceTimersByTimeAsync(1)
        expect(await second).toHaveProperty("value")
        expect(await read()).toHaveProperty("value")
        expect(await read()).toHaveProperty("value")
        expect(await read()).toMatchObject({ error: { reason: "rateLimit", outcome: "notDispatched" } })
        expect(calls).toBe(4)
    })

    test(`${mode}: bursts within Fluxer's refills never wait and never meet a 429`, async () => {
        const client = await setup(mode)
        const { take, refused } = fluxerCreateBucket()
        stubFetchWithHostedDiscovery(async () => take())
        for (const size of [10, 8, 6, 6, 6, 6, 6, 6]) {
            const started = performance.now()
            const burst = Array.from({ length: size }, () =>
                outcome(client.rest.request({ method: "POST", path: "/channels/20/messages", body: { content: "x" } })),
            )
            for (const result of await Promise.all(burst)) expect(result).toHaveProperty("value")
            // The clock only moves below, so a held request would never settle
            expect(performance.now()).toBe(started)
            await vi.advanceTimersByTimeAsync(3_000)
        }
        expect(refused()).toBe(0)
    })

    test(`${mode}: one slow answer after a quiet time holds up no other request of its route`, async () => {
        const client = await setup(mode)
        const { take, refused } = fluxerCreateBucket()
        let calls = 0
        stubFetchWithHostedDiscovery(async () => {
            const answer = take()
            // The third request of the second burst is the one that tests the refill, and its answer takes six seconds
            await new Promise((resolve) => setTimeout(resolve, ++calls === 21 ? 6_000 : 50))
            return answer
        })
        const burst = (size: number) => {
            const settled: number[] = []
            const started = performance.now()
            const all = Array.from({ length: size }, () =>
                outcome(
                    client.rest.request({ method: "POST", path: "/channels/20/messages", body: { content: "x" } }),
                ).then((result) => {
                    expect(result).toHaveProperty("value")
                    settled.push(performance.now() - started)
                }),
            )
            return { settled, all: Promise.all(all) }
        }
        const first = burst(18)
        await vi.advanceTimersByTimeAsync(8_000)
        await first.all
        const second = burst(12)
        await vi.advanceTimersByTimeAsync(300)
        expect(second.settled).toHaveLength(11)
        await vi.advanceTimersByTimeAsync(6_000)
        await second.all
        expect(refused()).toBe(0)
    })

    test(`${mode}: a rate-limited request that is out of time for an answer fails without being sent`, async () => {
        const client = await setup(mode)
        let calls = 0
        stubFetchWithHostedDiscovery(async () => {
            const left = [1, 0][calls++] ?? 0
            await new Promise((resolve) => setTimeout(resolve, 200))
            return limited("channel:typing::channel_id", left, { limit: 5, resetAfter: 5 })
        })
        const write = (timeoutMs?: number) =>
            outcome(client.messages.typing("20", timeoutMs === undefined ? {} : { timeoutMs }))
        const answered = [write(), write()]
        await hostTurnsUntil(() => calls === 2)
        await vi.advanceTimersByTimeAsync(200)
        for (const result of await Promise.all(answered)) expect(result).toHaveProperty("value")
        // The bucket is empty and gets a free request in one second. Every answer so far took 200 ms
        const late = write(1_100)
        const inTime = write(1_300)
        await vi.advanceTimersByTimeAsync(0)
        expect(await late).toMatchObject({ error: { reason: "rateLimit", outcome: "notDispatched" } })
        await vi.advanceTimersByTimeAsync(1_300)
        expect(await inTime).toHaveProperty("value")
        expect(calls).toBe(3)
    })

    test(`${mode}: a request that no rate limit holds is sent however little time it has`, async () => {
        const client = await setup(mode)
        let calls = 0
        stubFetchWithHostedDiscovery(async () => {
            await new Promise((resolve) => setTimeout(resolve, ++calls === 1 ? 200 : 20))
            return limited("channel:typing::channel_id", 4, { limit: 5, resetAfter: 1 })
        })
        const first = outcome(client.messages.typing("20"))
        await hostTurnsUntil(() => calls === 1)
        await vi.advanceTimersByTimeAsync(200)
        expect(await first).toHaveProperty("value")
        const short = outcome(client.messages.typing("20", { timeoutMs: 50 }))
        await vi.advanceTimersByTimeAsync(50)
        expect(await short).toHaveProperty("value")
    })

    test(`${mode}: refusing a short deadline preserves a coordinator pause and returns the last local slot`, async () => {
        let grants = 0
        let calls = 0
        const client = await setup(mode, {
            acquire: async () => ({ delayMs: ++grants === 2 ? 100 : 0, scope: "bucket" }),
            report: async () => {},
        })
        stubFetchWithHostedDiscovery(async () => {
            calls++
            return limited("channel:typing::channel_id", 1, { limit: 5, resetAfter: 10 })
        })
        expect(await outcome(client.messages.typing("20"))).toHaveProperty("value")
        expect(await outcome(client.messages.typing("20", { timeoutMs: 50 }))).toMatchObject({
            error: { reason: "rateLimit", outcome: "notDispatched", retryAfterMs: 100 },
        })
        const next = outcome(client.messages.typing("20", { timeoutMs: 500 }))
        await vi.advanceTimersByTimeAsync(99)
        expect(calls).toBe(1)
        await vi.advanceTimersByTimeAsync(1)
        expect(await next).toHaveProperty("value")
        expect(calls).toBe(2)
    })

    test(`${mode}: a late coordinator grant cannot override a newer bucket pause`, async () => {
        const held = Promise.withResolvers<{ delayMs: number }>()
        let grants = 0
        let calls = 0
        const client = await setup(mode, {
            acquire: async () => {
                if (++grants === 2) return held.promise
                return { delayMs: grants === 3 ? 100 : 0, scope: "bucket" }
            },
            report: async () => {},
        })
        stubFetchWithHostedDiscovery(async () => {
            calls++
            return limited("channel:typing::channel_id", 2, { limit: 5, resetAfter: 10 })
        })
        const write = () => outcome(client.messages.typing("20", { timeoutMs: 500 }))
        expect(await write()).toHaveProperty("value")
        const first = write()
        await hostTurnsUntil(() => grants === 2)
        const second = write()
        await hostTurnsUntil(() => grants === 3 && client.diagnostics().rest.queuedRequests === 1)
        held.resolve({ delayMs: 0 })
        await vi.advanceTimersByTimeAsync(99)
        expect(calls).toBe(1)
        await vi.advanceTimersByTimeAsync(1)
        expect(await Promise.all([first, second])).toEqual([{ value: undefined }, { value: undefined }])
        expect(calls).toBe(3)
    })

    test.each([
        ["uses a grant with an ID after a newer local pause", { ids: true, resetAfter: 10, asked: 3 }],
        ["asks again after a pause that a grant with an ID may not outlast", { ids: true, resetAfter: 40, asked: 4 }],
        ["asks again when the grant had no ID", { ids: false, resetAfter: 10, asked: 4 }],
    ] as const)(`${mode}: a coordinated request %s`, async (_title, { ids, resetAfter, asked }) => {
        const held = Promise.withResolvers<void>()
        const drained = Promise.withResolvers<Response>()
        const reported: (string | undefined)[] = []
        let grants = 0
        let calls = 0
        const client = await setup(mode, {
            acquire: async () => {
                const id = `grant_${++grants}`
                if (grants === 3) await held.promise
                return { delayMs: 0, ...(ids ? { requestId: id } : {}) }
            },
            report: async (observation) => {
                reported.push(observation.requestId)
            },
        })
        stubFetchWithHostedDiscovery(async () => {
            calls++
            if (calls === 2) return drained.promise
            return limited("channel:typing::channel_id", 2, { limit: 5, resetAfter })
        })
        const write = () => outcome(client.messages.typing("20"))
        expect(await write()).toHaveProperty("value")
        const second = write()
        await hostTurnsUntil(() => calls === 2)
        const third = write()
        await hostTurnsUntil(() => grants === 3)
        // This answer empties the bucket while the coordinator still grants the third request
        drained.resolve(limited("channel:typing::channel_id", 0, { limit: 5, resetAfter }))
        expect(await second).toHaveProperty("value")
        held.resolve()
        await vi.advanceTimersByTimeAsync(resetAfter * 200 - 1)
        expect(calls).toBe(2)
        await vi.advanceTimersByTimeAsync(1)
        expect(await third).toHaveProperty("value")
        expect(grants).toBe(asked)
        expect(reported).toEqual(ids ? ["grant_1", "grant_2", `grant_${asked}`] : [undefined, undefined, undefined])
    })

    test.each(["network", "timeout"] as const)(
        `${mode}: a %s failure releases a refill probe after one conservative interval`,
        async (failure) => {
            const client = await setup(mode)
            let calls = 0
            stubFetchWithHostedDiscovery(async (_url, init) => {
                if (++calls === 2) {
                    if (failure === "network") throw Object.assign(new Error("lost probe"), { code: "ECONNRESET" })
                    return new Promise<Response>((_, reject) =>
                        init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true }),
                    )
                }
                return limited("channel:typing::channel_id", 0, { limit: 10, resetAfter: 2 })
            })
            const write = () => outcome(client.messages.typing("20", { timeoutMs: 1_000 }))
            expect(await write()).toHaveProperty("value")
            await vi.advanceTimersByTimeAsync(250)
            const lost = outcome(client.messages.typing("20", { timeoutMs: 50 }))
            if (failure === "timeout") await vi.advanceTimersByTimeAsync(50)
            expect(await lost).toMatchObject({ error: { reason: failure } })
            const first = write()
            const second = write()
            await vi.advanceTimersByTimeAsync(222)
            expect(calls).toBe(2)
            await vi.advanceTimersByTimeAsync(1)
            expect(calls).toBe(3)
            await vi.advanceTimersByTimeAsync(250)
            expect(await Promise.all([first, second])).toEqual([{ value: undefined }, { value: undefined }])
        },
    )

    test(`${mode}: nickname and role-set PATCH operations learn Fluxer's shared member-update bucket`, async () => {
        const client = await setup(mode)
        let calls = 0
        stubFetchWithHostedDiscovery(async (url, init) => {
            expect(url).toBe("https://fluxer.com/api/v1/guilds/20/members/30")
            expect(init.method).toBe("PATCH")
            return Response.json(
                { user: { id: "30", username: "fixture" }, roles: [], joined_at: "2026-09-08T12:00:00Z" },
                {
                    headers: limited("guild:member:update::guild_id", ++calls === 3 ? 0 : 10).headers,
                },
            )
        })
        const target = { guildId: "20", userId: "30" }
        expect(await outcome(client.members.setNickname(target, "Fixture"))).toHaveProperty("value")
        expect(await outcome(client.members.setRoles(target, []))).toHaveProperty("value")
        expect(await outcome(client.members.setNickname(target, "Fixture"))).toHaveProperty("value")
        const queued = outcome(client.members.setRoles(target, [], { timeoutMs: 100 }))
        expect(await queued).toMatchObject({
            error: { reason: "rateLimit", outcome: "notDispatched", retryAfterMs: 1_000 },
        })
        expect(calls).toBe(3)
    })
    test(`${mode}: learned sharing blocks a different operation on the same resource`, async () => {
        const client = await setup(mode)
        let calls = 0
        stubFetchWithHostedDiscovery(async () => limited("channel:typing::channel_id", ++calls === 3 ? 0 : 10))
        const target = { channelId: "20", id: "10" }
        await outcome(client.messages.typing("20"))
        await outcome(client.messages.delete(target))
        await outcome(client.messages.typing("20"))
        const queued = outcome(client.messages.delete(target, { timeoutMs: 100 }))
        expect(await queued).toMatchObject({
            error: { reason: "rateLimit", outcome: "notDispatched", retryAfterMs: 1_000 },
        })
        expect(calls).toBe(3)
        await vi.advanceTimersByTimeAsync(1000)
        expect(await outcome(client.messages.delete(target))).toEqual({ value: undefined })
    })

    test(`${mode}: synthetic distinct same-channel DELETE buckets do not block each other`, async () => {
        const client = await setup(mode)
        let calls = 0
        stubFetchWithHostedDiscovery(async (url) => {
            calls++
            return url.includes("/attachments/")
                ? limited("attachment:delete", 0)
                : limited("channel:message:delete::channel_id", 10)
        })
        const target = { channelId: "20", id: "10" }
        await outcome(client.messages.delete(target))
        await outcome(client.messages.deleteAttachment(target, "30"))
        const independent = outcome(client.messages.delete(target, { timeoutMs: 100 }))
        await vi.advanceTimersByTimeAsync(110)
        expect(await independent).toEqual({ value: undefined })
        expect(calls).toBe(3)
    })

    test(`${mode}: a synthetic parameterless bucket shares across channels`, async () => {
        const client = await setup(mode)
        let calls = 0
        stubFetchWithHostedDiscovery(async () => limited("attachment:delete", ++calls === 3 ? 0 : 10))
        const first = { channelId: "20", id: "10" },
            second = { channelId: "21", id: "11" }
        await outcome(client.messages.deleteAttachment(first, "30"))
        await outcome(client.messages.deleteAttachment(second, "31"))
        await outcome(client.messages.deleteAttachment(first, "30"))
        const queued = outcome(client.messages.deleteAttachment(second, "31", { timeoutMs: 100 }))
        await vi.advanceTimersByTimeAsync(110)
        expect(await queued).toMatchObject({ error: { outcome: "notDispatched" } })
        expect(calls).toBe(3)
    })

    test(`${mode}: depleted leaky buckets admit one fair refill probe at a time`, async () => {
        const client = await setup(mode)
        const calls: string[] = []
        stubFetchWithHostedDiscovery(async (url, init) => {
            calls.push(`${init.method} ${url}`)
            return limited("channel:typing::channel_id", calls.length < 3 ? 3 - calls.length : 0, {
                limit: 4,
                resetAfter: 4,
            })
        })
        const target = { channelId: "20", id: "10" }
        expect(await outcome(client.messages.typing("20"))).toHaveProperty("value")
        expect(await outcome(client.messages.delete(target))).toHaveProperty("value")
        expect(await outcome(client.messages.typing("20"))).toHaveProperty("value")

        const first = outcome(client.messages.delete(target))
        const second = outcome(client.messages.typing("20"))
        const third = outcome(client.messages.delete(target))
        await vi.advanceTimersByTimeAsync(999)
        expect(calls).toHaveLength(3)
        await vi.advanceTimersByTimeAsync(1)
        expect(calls).toHaveLength(4)
        expect(await first).toEqual({ value: undefined })
        await vi.advanceTimersByTimeAsync(999)
        expect(calls).toHaveLength(4)
        await vi.advanceTimersByTimeAsync(1)
        expect(calls).toHaveLength(5)
        expect(await second).toEqual({ value: undefined })
        await vi.advanceTimersByTimeAsync(1000)
        expect(calls).toHaveLength(6)
        expect(await third).toEqual({ value: undefined })
        expect(calls.slice(3).map((call) => call.split(" ", 1)[0])).toEqual(["DELETE", "POST", "DELETE"])
    })

    // The probe's answer can reopen the bucket before its full reset, so failing at once would refuse a request in time
    test(`${mode}: a request behind a refill probe waits for its answer though the full reset passes its deadline`, async () => {
        const client = await setup(mode)
        let calls = 0
        let answerProbe!: (response: Response) => void
        stubFetchWithHostedDiscovery(async () => {
            if (++calls === 4)
                return new Promise<Response>((resolve) => {
                    answerProbe = resolve
                })
            return limited("channel:typing::channel_id", calls < 3 ? 3 - calls : 0, { limit: 4, resetAfter: 4 })
        })
        for (let index = 0; index < 3; index++)
            expect(await outcome(client.messages.typing("20"))).toHaveProperty("value")
        // The depleted bucket admits one refill probe after a quarter of its four second reset
        const probe = outcome(client.messages.typing("20"))
        await vi.advanceTimersByTimeAsync(1_000)
        expect(calls).toBe(4)
        // The full reset is three seconds away, past this two second deadline
        const queued = outcome(client.messages.typing("20", { timeoutMs: 2_000 }))
        await hostTurnsUntil(() => client.diagnostics().rest.queuedRequests === 1)
        answerProbe(limited("channel:typing::channel_id", 1, { limit: 4, resetAfter: 3 }))
        expect(await probe).toEqual({ value: undefined })
        expect(await queued).toEqual({ value: undefined })
        expect(calls).toBe(5)
    })

    // Fluxer rounds its header up from the precise body, and a proxy may answer for longer than a body it passes on,
    // so the longer of the two waits is kept
    test(`${mode}: a 429 body shorter than its Retry-After header waits for the header`, async () => {
        const client = await setup(mode)
        let calls = 0
        stubFetchWithHostedDiscovery(async () => {
            calls++
            if (calls > 1) return limited("channel:typing::channel_id", 0, { limit: 4, resetAfter: 4 })
            const headers = limited("channel:typing::channel_id", 0, { limit: 4, resetAfter: 4 }).headers
            headers.set("retry-after", "1")
            return Response.json({ retry_after: 0.428 }, { status: 429, headers })
        })
        const operation = outcome(client.messages.typing("20"))
        await vi.advanceTimersByTimeAsync(0)
        expect(calls).toBe(1)
        await vi.advanceTimersByTimeAsync(999)
        expect(calls).toBe(1)
        await vi.advanceTimersByTimeAsync(1)
        expect(await operation).toEqual({ value: undefined })
        expect(calls).toBe(2)
    })
}

const announcementBuckets = [
    { operation: "follow", hash: "178d355aa4cdba76", route: "POST /channels/:channel/followers" },
    { operation: "fetchFollowerStats", hash: "ba708c5c56887621", route: "GET /channels/:channel/follower-stats" },
    { operation: "publish", hash: "a6f540055efc5dd3", route: "POST /channels/:channel/messages/:message/crosspost" },
    {
        operation: "fetchCrosspostSource",
        hash: "93dfc23c50db1e32",
        route: "GET /channels/:channel/messages/:message/crosspost-source",
    },
] as const

type AnnouncementOperation = (typeof announcementBuckets)[number]["operation"]

async function setupAnnouncementBuckets(mode: Mode) {
    fakeHostTime()
    const scope = Scope.makeUnsafe()
    const defaultTest = mode === "default" ? createDefaultTestClient() : undefined
    const nativeTest =
        mode === "native" ? await Effect.runPromise(createNativeTestClient().pipe(Scope.provide(scope))) : undefined
    onTestFinished(async () => {
        if (defaultTest) await defaultTest.shutdown()
        await Effect.runPromise(Scope.close(scope, Exit.void))
    })
    const api = (defaultTest ?? nativeTest)!
    return {
        rest: api.rest,
        fixtures: api.fixtures,
        queued: () => api.client.diagnostics().rest.queuedRequests,
        call(operation: AnnouncementOperation, channelId: string, targetId: string, timeoutMs?: number) {
            const options = timeoutMs === undefined ? undefined : { timeoutMs }
            const target = { channelId, id: targetId }
            switch (operation) {
                case "follow":
                    return outcome(api.client.channels.follow(channelId, { targetChannelId: targetId }, options))
                case "fetchFollowerStats":
                    return outcome(api.client.channels.fetchFollowerStats(channelId, options))
                case "publish":
                    return outcome(api.client.messages.publish(target, options))
                case "fetchCrosspostSource":
                    return outcome(api.client.messages.fetchCrosspostSource(target, options))
            }
        },
    }
}

for (const mode of modes) {
    for (const { operation, hash, route } of announcementBuckets) {
        test(`${mode}: ${operation} learns its channel bucket without partitioning by message or follow target`, async () => {
            const api = await setupAnnouncementBuckets(mode)
            const counts = new Map<string, number>()
            const responses = api.rest.respond(route, (request) => {
                const parts = request.path.split("/")
                const channelId = parts[2]!
                const count = (counts.get(channelId) ?? 0) + 1
                counts.set(channelId, count)
                const body =
                    operation === "follow"
                        ? { channel_id: channelId, webhook_id: "40" }
                        : operation === "fetchFollowerStats"
                          ? { channel_count: 2, guild_count: 1 }
                          : operation === "publish"
                            ? api.fixtures.message({ id: parts[4]!, channel_id: channelId })
                            : {
                                  guild: {
                                      id: "40",
                                      name: "Fixture community",
                                      description: null,
                                      features: [],
                                      approximate_member_count: null,
                                      approximate_presence_count: null,
                                      discoverable: false,
                                  },
                              }
                return {
                    body,
                    headers: {
                        "x-ratelimit-bucket": hash,
                        "x-ratelimit-remaining": channelId === "20" && count >= 2 ? "0" : "10",
                        "x-ratelimit-reset-after": "1",
                    },
                }
            })

            // Both channels must learn the same provider hash before one is depleted. An unknown
            // hash shares conservatively, so removing the parameterized registry entry fails isolation.
            expect(await api.call(operation, "20", "30")).toHaveProperty("value")
            expect(await api.call(operation, "21", "31")).toHaveProperty("value")
            expect(await api.call(operation, "20", "32")).toHaveProperty("value")

            let sameChannelSettled = false
            const sameChannel = api.call(operation, "20", "33", 100).then((result) => {
                sameChannelSettled = true
                return result
            })
            // Observe admission through public diagnostics without advancing the clock or polling elapsed time.
            await hostTurnsUntil(() => sameChannelSettled || api.queued() === 1)
            let otherChannelSettled = false
            const otherChannel = api.call(operation, "21", "34", 100).then((result) => {
                otherChannelSettled = true
                return result
            })
            await hostTurnsUntil(() => otherChannelSettled || api.queued() === 2)
            await vi.advanceTimersByTimeAsync(100)

            expect(await sameChannel).toMatchObject({
                error: { reason: "rateLimit", outcome: "notDispatched", retryAfterMs: 1_000 },
            })
            expect(await otherChannel).toHaveProperty("value")
            expect(responses.requests().map((request) => request.path.split("/")[2])).toEqual(["20", "21", "20", "21"])
            if (operation === "follow")
                expect(responses.requests().map((request) => request.body)).toEqual([
                    { webhook_channel_id: "30" },
                    { webhook_channel_id: "31" },
                    { webhook_channel_id: "32" },
                    { webhook_channel_id: "34" },
                ])

            await vi.advanceTimersByTimeAsync(900)
            expect(await api.call(operation, "20", "35")).toHaveProperty("value")
            expect(responses.requests()).toHaveLength(5)
        })
    }
}

const channelRoute = (channel: string, method = "GET") => rateRoute(method, `/channels/${channel}/messages/10`, channel)

test("learned channel buckets isolate resources and scheduler owners", () => {
    const state = new RateLimits(),
        other = new RateLimits()
    const first = channelRoute("20"),
        second = channelRoute("21")
    state.observe(state.begin(first), limited("channel:message:read::channel_id", 0), 0)
    state.observe(state.begin(second), limited("channel:message:read::channel_id", 10), 0)
    expect(state.wait(first.key, 1)).toBe(1000)
    expect(state.wait(second.key, 1)).toBe(0)
    expect(other.wait(first.key, 1)).toBe(0)
})

test("guild, user and webhook resource bindings stay separate, including nested guild leave paths", () => {
    for (const [template, firstPath, secondPath, firstWebhook, secondWebhook] of [
        ["guild:leave::guild_id", "/users/@me/guilds/20", "/users/@me/guilds/21"],
        ["user:profile::target_id", "/users/20/profile", "/users/21/profile"],
        ["webhook:message_get::webhook_id", "/messages/10", "/messages/10", "20", "21"],
    ]) {
        const state = new RateLimits()
        const first = rateRoute("GET", firstPath!, "20", undefined, firstWebhook)
        const second = rateRoute("GET", secondPath!, "21", undefined, secondWebhook)
        state.observe(state.begin(first), limited(template!, 0), 0)
        state.observe(state.begin(second), limited(template!, 10), 0)
        expect(state.wait(first.key, 1)).toBe(1000)
        expect(state.wait(second.key, 1)).toBe(0)
    }
})

// Fluxer 4749eb7f: ChannelRateLimitConfig and GuildRateLimitConfig give every thread, thread member and forum post route
// a bucket that is enforced per channel or community. A thread is a channel, so thread-member routes use the thread's ID
test("thread, thread member and forum post buckets stay separate per channel or community", () => {
    for (const [template, method, firstPath, secondPath] of [
        ["channel:thread:create::channel_id", "POST", "/channels/20/threads", "/channels/21/threads"],
        [
            "channel:thread:create::channel_id",
            "POST",
            "/channels/20/messages/9/threads",
            "/channels/21/messages/9/threads",
        ],
        ["guild:threads:active::guild_id", "GET", "/guilds/20/threads/active", "/guilds/21/threads/active"],
        [
            "channel:threads:archived:list::channel_id",
            "GET",
            "/channels/20/threads/archived/public?limit=50",
            "/channels/21/threads/archived/public?limit=50",
        ],
        [
            "channel:threads:search::channel_id",
            "GET",
            "/channels/20/threads/search?name=a",
            "/channels/21/threads/search?name=a",
        ],
        [
            "channel:thread:member:put::channel_id",
            "PUT",
            "/channels/20/thread-members/@me",
            "/channels/21/thread-members/@me",
        ],
        [
            "channel:thread:member:put::channel_id",
            "PUT",
            "/channels/20/thread-members/40",
            "/channels/21/thread-members/40",
        ],
        [
            "channel:thread:member:delete::channel_id",
            "DELETE",
            "/channels/20/thread-members/40",
            "/channels/21/thread-members/40",
        ],
        [
            "channel:thread:member:get::channel_id",
            "GET",
            "/channels/20/thread-members/40",
            "/channels/21/thread-members/40",
        ],
        [
            "channel:thread:members:list::channel_id",
            "GET",
            "/channels/20/thread-members?limit=100",
            "/channels/21/thread-members?limit=100",
        ],
        [
            "channel:thread:member:settings::channel_id",
            "PATCH",
            "/channels/20/thread-members/@me/settings",
            "/channels/21/thread-members/@me/settings",
        ],
        ["channel:post_data::channel_id", "POST", "/channels/20/post-data", "/channels/21/post-data"],
    ] as const) {
        const state = new RateLimits()
        const first = rateRoute(method, firstPath, "20")
        const second = rateRoute(method, secondPath, "21")
        state.observe(state.begin(first), limited(template, 0), 0)
        state.observe(state.begin(second), limited(template, 10), 0)
        expect(state.wait(first.key, 1)).toBe(1000)
        expect(state.wait(second.key, 1)).toBe(0)
    }
})

test("older responses cannot remap a newer bucket or reopen exhausted capacity", () => {
    const state = new RateLimits(),
        route = channelRoute("20")
    const older = state.begin(route),
        newer = state.begin(route)
    state.observe(newer, limited("channel:message:read::channel_id", 0), 0)
    state.observe(older, limited("channel:pins::channel_id", 10), 10)
    expect(state.wait(route.key, 20)).toBe(1000)
    state.observe(state.begin(route), limited("channel:message:read::channel_id", 10), 30)
    expect(state.wait(route.key, 40)).toBe(1030)
})

test("zero remaining uses one conservative refill probe without inferring a reusable leak rate", () => {
    const state = new RateLimits()
    const route = channelRoute("20")
    state.observe(state.begin(route), limited("channel:message:read::channel_id", 0, { limit: 4, resetAfter: 4 }), 0)
    expect(state.wait(route.key, 999)).toBe(1000)
    expect(state.wait(route.key, 1000)).toBe(0)
    state.reserve(route.key, 1000)
    const probe = state.begin(route)
    // The next one may follow after the longest time one refill can take, not only after the full reset
    expect(state.wait(route.key, 1000)).toBe(1000 + Math.ceil(4000 / 3))
    state.observe(probe, limited("channel:message:read::channel_id", 0, { limit: 4, resetAfter: 4 }), 1001)
    expect(state.wait(route.key, 1002)).toBe(2001)
})

test("a precise 429 delay can shorten only its own observed refill probe", () => {
    const state = new RateLimits()
    const route = channelRoute("20")
    const first = state.begin(route)
    const key = state.observe(first, limited("channel:message:read::channel_id", 0, { limit: 4, resetAfter: 4 }), 0)
    state.pause(key, 428, 0, first.sequence)
    expect(state.wait(route.key, 1)).toBe(428)

    const newer = state.begin(route)
    state.observe(newer, limited("channel:message:read::channel_id", 0, { limit: 4, resetAfter: 8 }), 10)
    state.pause(key, 100, 10, first.sequence)
    expect(state.wait(route.key, 11)).toBe(2010)
})

test("a completed refill probe may restore only the remaining capacity it observes", () => {
    const state = new RateLimits()
    const route = channelRoute("20")
    state.observe(state.begin(route), limited("channel:message:read::channel_id", 0, { limit: 4, resetAfter: 4 }), 0)
    state.reserve(route.key, 1000)
    const probe = state.begin(route)
    state.observe(probe, limited("channel:message:read::channel_id", 2, { limit: 4, resetAfter: 2 }), 1001)
    expect(state.wait(route.key, 1002)).toBe(0)
    state.reserve(route.key, 1002)
    expect(state.wait(route.key, 1002)).toBe(0)
    state.reserve(route.key, 1002)
    expect(state.wait(route.key, 1002)).toBe(4000)
})

test("incomplete or changing leaky-bucket metadata retains the full-reset fallback", () => {
    const route = channelRoute("20")
    for (const response of [
        limited("channel:message:read::channel_id", 0, { resetAfter: 4 }),
        limited("channel:message:read::channel_id", 0, { limit: 0, resetAfter: 4 }),
    ]) {
        const state = new RateLimits()
        state.observe(state.begin(route), response, 0)
        expect(state.wait(route.key, 1000)).toBe(4000)
    }

    const state = new RateLimits()
    state.observe(state.begin(route), limited("channel:message:read::channel_id", 0, { limit: 4, resetAfter: 4 }), 0)
    state.observe(state.begin(route), limited("channel:message:read::channel_id", 0, { limit: 8, resetAfter: 4 }), 10)
    expect(state.wait(route.key, 1000)).toBe(4010)
})

test("relative refill pacing is independent of the provider's absolute clock", () => {
    const state = new RateLimits()
    const route = channelRoute("20")
    const response = limited("channel:message:read::channel_id", 0, { limit: 4, resetAfter: 4 })
    response.headers.set("x-ratelimit-reset", "1")
    state.observe(state.begin(route), response, 100)
    expect(state.wait(route.key, 1099)).toBe(1100)
})

test("an older response cannot release a newer refill probe", () => {
    const state = new RateLimits()
    const route = channelRoute("20")
    state.observe(state.begin(route), limited("channel:message:read::channel_id", 0, { limit: 4, resetAfter: 4 }), 0)
    const older = state.begin(route)
    state.reserve(route.key, 1000)
    const probe = state.begin(route)
    state.observe(older, limited("channel:message:read::channel_id", 0, { limit: 4, resetAfter: 4 }), 1001)
    expect(state.wait(route.key, 1002)).toBe(1000 + Math.ceil(4000 / 3))
    state.observe(probe, limited("channel:message:read::channel_id", 0, { limit: 4, resetAfter: 4 }), 1003)
    expect(state.wait(route.key, 1004)).toBe(2003)
})

test("a later unmapped route cannot unlock or overrule an outstanding refill probe", () => {
    const state = new RateLimits()
    const route = channelRoute("20")
    const otherRoute = channelRoute("20", "POST")
    state.observe(state.begin(route), limited("channel:message:read::channel_id", 0, { limit: 4, resetAfter: 4 }), 0)
    state.reserve(route.key, 1000)
    const probe = state.begin(route)
    const other = state.begin(otherRoute)
    const key = state.observe(other, limited("channel:message:read::channel_id", 0, { limit: 4, resetAfter: 4 }), 1001)
    const nextProbe = 1000 + Math.ceil(4000 / 3)
    expect(state.wait(route.key, 1002)).toBe(nextProbe)
    state.pause(key, 1500, 1002, other.sequence)
    expect(state.wait(route.key, 1003)).toBe(nextProbe)

    state.observe(probe, limited("channel:message:read::channel_id", 2, { limit: 4, resetAfter: 2 }), 1004)
    // The other route's empty bucket still holds, for the longest time one refill can take instead of the full reset
    expect(state.wait(route.key, 1005)).toBe(1004 + Math.ceil(4000 / 3))
})

test("a later unmapped denial closes capacity restored by the exact refill probe", () => {
    const state = new RateLimits()
    const route = channelRoute("20")
    const otherRoute = channelRoute("20", "POST")
    state.observe(state.begin(route), limited("channel:message:read::channel_id", 0, { limit: 4, resetAfter: 4 }), 0)
    state.reserve(route.key, 1000)
    const probe = state.begin(route)
    const other = state.begin(otherRoute)
    state.observe(probe, limited("channel:message:read::channel_id", 2, { limit: 4, resetAfter: 2 }), 1001)
    expect(state.wait(route.key, 1002)).toBe(0)
    state.observe(other, limited("channel:message:read::channel_id", 0, { limit: 4, resetAfter: 4 }), 1003)
    expect(state.wait(route.key, 1004)).toBe(2003)
})

test("an idle alias cannot expire while its single refill probe is due", () => {
    const state = new RateLimits()
    const route = channelRoute("20")
    state.observe(state.begin(route), limited("channel:message:read::channel_id", 0, { limit: 2, resetAfter: 600 }), 0)
    expect(state.wait(route.key, 300_001)).toBe(0)
    state.reserve(route.key, 300_001)
    state.begin(route)
    expect(state.wait(route.key, 300_001)).toBe(600_000)
})

test("remapping keeps an unexpired prior denial without joining independent buckets permanently", () => {
    const state = new RateLimits(),
        route = channelRoute("20")
    state.observe(state.begin(route), limited("channel:message:read::channel_id", 0), 0)
    state.observe(state.begin(route), limited("channel:pins::channel_id", 10), 10)
    expect(state.wait(route.key, 20)).toBe(1000)
    expect(state.wait(route.key, 1001)).toBe(0)
    state.observe(state.begin(channelRoute("20", "POST")), limited("channel:message:read::channel_id", 0), 1002)
    expect(state.wait(route.key, 1003)).toBe(0)
})

test("idle aliases expire, while aliases carrying an active denial remain effective", () => {
    const state = new RateLimits(),
        first = channelRoute("20"),
        second = channelRoute("20", "POST")
    state.observe(state.begin(first), limited("channel:message:read::channel_id", 10), 0)
    state.observe(state.begin(second), limited("channel:message:read::channel_id", 10), 0)
    expect(state.wait(second.key, 300_001)).toBe(0)
    state.observe(state.begin(first), limited("channel:message:read::channel_id", 0), 300_002)
    expect(state.wait(second.key, 300_003)).toBe(0)
    const held = limited("channel:pins::channel_id", 0)
    held.headers.set("x-ratelimit-reset-after", "600")
    state.observe(state.begin(second), held, 300_004)
    expect(state.wait(second.key, 600_005)).toBe(900_004)
})

test("unknown templates are conservatively shared, and missing declared resources cannot bypass a denial", () => {
    const state = new RateLimits(),
        first = channelRoute("20"),
        second = channelRoute("21")
    state.observe(state.begin(first), limited("future-template", 10), 0)
    state.observe(state.begin(second), limited("future-template", 0), 0)
    expect(state.wait(first.key, 1)).toBe(1000)
    const noResource = rateRoute("GET", "/new-route", "new")
    const response = new Response(null, {
        status: 429,
        headers: {
            "x-ratelimit-bucket": createHash("sha256").update("channel:pins::channel_id").digest("hex").slice(0, 16),
        },
    })
    const key = state.observe(state.begin(noResource), response, 1001)
    state.pause(key, 2001, 1001)
    expect(state.wait(second.key, 1002)).toBe(2001)
})

test("the caller's entrance sounds and poll votes bind only their path resources", () => {
    for (const [template, first, other] of [
        [
            "voice:entrance_sound:play::user_id::channel_id",
            "/voice/channels/20/entrance-sound",
            "/voice/channels/21/entrance-sound",
        ],
        [
            "channel:poll_votes:message::channel_id::message_id",
            "/channels/20/polls/30/answers/@me",
            "/channels/20/polls/31/answers/@me",
        ],
    ] as const) {
        const state = new RateLimits()
        const method = first.startsWith("/voice") ? "POST" : "PUT"
        const a = rateRoute(method, first, "voice-or-poll")
        const b = rateRoute(method, other, "voice-or-poll")
        expect(state.observe(state.begin(a), limited(template, 2), 0)).not.toBe("overflow")
        expect(state.wait(channelRoute("99"), 1)).toBe(0)
        state.observe(state.begin(b), limited(template, 1), 2)
        state.observe(state.begin(a), limited(template, 0), 3)
        expect(state.wait(a, 4)).toBe(1003)
        expect(state.wait(b, 4)).toBe(0)
        expect(state.wait(channelRoute("99"), 4)).toBe(0)
    }
})

test("an unbound positive observation does not pause unrelated routes, but exhaustion still does", () => {
    const state = new RateLimits()
    const route = rateRoute("GET", "/unknown-resource", "new")
    state.observe(state.begin(route), limited("channel:pins::channel_id", 1), 0)
    expect(state.wait(channelRoute("99"), 1)).toBe(0)
    state.observe(state.begin(route), limited("channel:pins::channel_id", 0), 2)
    expect(state.wait(channelRoute("99"), 3)).toBe(1002)
})

test("expression lookups share one caller-wide bucket without pausing unrelated routes", () => {
    for (const [template, kind] of [
        ["guild:emoji:metadata::user_id", "emojis"],
        ["guild:emoji:source::user_id", "emojis"],
        ["guild:sticker:metadata::user_id", "stickers"],
        ["guild:sticker:source::user_id", "stickers"],
    ] as const) {
        const state = new RateLimits()
        const first = rateRoute("GET", `/${kind}/123/source`, kind)
        const second = rateRoute("GET", `/${kind}/456/source`, kind)
        // A success with capacity left must not hold back an unrelated channel request
        expect(state.observe(state.begin(first), limited(template, 10), 0)).not.toBe("overflow")
        expect(state.wait(channelRoute("20").key, 1)).toBe(0)
        // Fluxer keeps one bucket per caller, so exhausting it through one expression also delays the other
        state.observe(state.begin(second), limited(template, 0), 2)
        expect(state.wait(first.key, 3)).toBe(1002)
        expect(state.wait(channelRoute("20").key, 3)).toBe(0)
    }
})

// Fluxer 6aa78b49: GuildRateLimitConfig and ChannelRateLimitConfig hold the soundboard buckets
test("soundboard management buckets stay separate per community", () => {
    for (const [template, method, sound] of [
        ["guild:soundboard:list::guild_id", "GET", ""],
        ["guild:soundboard:create::guild_id", "POST", ""],
        ["guild:soundboard:update::guild_id", "PATCH", "/5"],
        ["guild:soundboard:delete::guild_id", "DELETE", "/5"],
    ] as const) {
        const state = new RateLimits()
        const first = rateRoute(method, `/guilds/20/soundboard-sounds${sound}`, "20")
        const second = rateRoute(method, `/guilds/21/soundboard-sounds${sound}`, "21")
        state.observe(state.begin(first), limited(template, 0), 0)
        state.observe(state.begin(second), limited(template, 10), 0)
        expect(state.wait(first.key, 1)).toBe(1000)
        expect(state.wait(second.key, 1)).toBe(0)
    }
})

test("soundboard sends and custom call sounds are limited per voice channel", () => {
    for (const [template, action] of [
        ["voice:soundboard:send::user_id::channel_id", "send-soundboard-sound"],
        ["voice:custom_call_sound:send::user_id::channel_id", "custom-call-sounds"],
    ] as const) {
        const state = new RateLimits()
        const first = rateRoute("POST", `/channels/20/${action}`, "20")
        const second = rateRoute("POST", `/channels/21/${action}`, "21")
        // The literal user_id must not count as a missing resource, which would slow every route
        expect(state.observe(state.begin(first), limited(template, 0), 0)).not.toBe("overflow")
        state.observe(state.begin(second), limited(template, 1), 0)
        expect(state.wait(first.key, 1)).toBe(1000)
        expect(state.wait(second.key, 1)).toBe(0)
    }
})

test("soundboard lookups share one caller-wide bucket without pausing unrelated routes", () => {
    for (const [template, firstPath, secondPath] of [
        ["guild:soundboard:source::user_id", "/soundboard-sounds/5/guild/20", "/soundboard-sounds/6/guild/21"],
        ["soundboard:default:list::user_id", "/soundboard-default-sounds", "/soundboard-default-sounds"],
    ] as const) {
        const state = new RateLimits()
        const first = rateRoute("GET", firstPath, "soundboard")
        const second = rateRoute("GET", secondPath, "soundboard")
        expect(state.observe(state.begin(first), limited(template, 10), 0)).not.toBe("overflow")
        state.observe(state.begin(second), limited(template, 0), 2)
        expect(state.wait(first.key, 3)).toBe(1002)
        expect(state.wait(channelRoute("20").key, 3)).toBe(0)
    }
})

test("coordinator waits follow only the denied invite before learning its bucket", () => {
    const state = new RateLimits()
    const first = rateRoute("GET", "/invites/first", "invites", "invites:code")
    const other = rateRoute("GET", "/invites/other", "invites", "invites:code")
    const inFlight = state.begin(first)
    state.pauseRoute(first, 200, 0)
    state.pauseRoute(first, 300, 10)
    expect(state.wait(first.key, 11)).toBe(300)
    expect(state.wait(other.key, 11)).toBe(0)
    state.observe(inFlight, limited("invite:read::invite_code", 2), 20)
    expect(state.wait(first.key, 21)).toBe(300)
    expect(state.wait(other.key, 21)).toBe(0)
    expect(state.wait(first.key, 300)).toBe(0)
})

test("coordinator waits still apply to every route learned in one bucket", () => {
    const state = new RateLimits()
    const first = channelRoute("20")
    const other = channelRoute("20", "POST")
    for (const route of [first, other])
        state.observe(state.begin(route), limited("channel:message:read::channel_id", 2), 0)
    state.pauseRoute(first, 300, 10)
    expect(state.wait(other.key, 11)).toBe(300)
    expect(state.wait(other.key, 300)).toBe(0)
})

test("provisional identities separate endpoint shapes and secrets stay out of retained keys", () => {
    expect(channelRoute("20").key).toBe(rateRoute("GET", "/channels/20/messages/11?limit=20", "20").key)
    expect(channelRoute("20").key).not.toBe(rateRoute("GET", "/channels/20/messages", "20").key)
    const first = rateRoute("GET", "/invites/private-code", "invites")
    const second = rateRoute("GET", "/invites/another-code", "invites")
    expect(first.key).not.toContain("private-code")
    expect(first.key).not.toBe(second.key)
    const state = new RateLimits()
    state.observe(state.begin(first), limited("invite:read::invite_code", 0), 0)
    state.observe(state.begin(second), limited("invite:read::invite_code", 10), 0)
    expect(state.wait(first.key, 1)).toBe(1000)
    expect(state.wait(second.key, 1)).toBe(0)
})

test("tracking pressure retains active denials and clears every pause on shutdown", () => {
    const state = new RateLimits()
    for (let index = 0; index < 2049; index++) {
        const route = channelRoute(String(index + 1))
        state.observe(state.begin(route), limited("channel:message:read::channel_id", 0), 0)
    }
    expect(state.wait(channelRoute("9999").key, 1)).toBe(1000)
    expect(state.wait(channelRoute("1").key, 1)).toBe(1000)
    state.clear()
    expect(state.wait(channelRoute("9999").key, 1)).toBe(0)
    expect(state.wait(channelRoute("1").key, 1)).toBe(0)
})

test("safe alias eviction discards learning, not a live denial", () => {
    const state = new RateLimits()
    for (let index = 0; index < 2049; index++) {
        state.observe(state.begin(channelRoute(String(index + 1))), limited("account-wide", 10), 0)
    }
    state.observe(state.begin(channelRoute("2049")), limited("account-wide", 0), 1)
    expect(state.wait(channelRoute("1").key, 2)).toBe(0)
    expect(state.wait(channelRoute("2").key, 2)).toBe(1001)
})

test("refreshing an alias keeps it ahead of older untouched entries during LRU eviction", () => {
    const state = new RateLimits()
    for (let index = 1; index <= 2048; index++) {
        state.observe(state.begin(channelRoute(String(index))), limited("account-wide", 10), 0)
    }
    // Touching the first route moves it to most-recently-used so eviction targets the second route instead
    expect(state.wait(channelRoute("1").key, 100)).toBe(0)
    state.observe(state.begin(channelRoute("2049")), limited("account-wide", 0), 101)
    expect(state.wait(channelRoute("1").key, 102)).toBe(1101)
    expect(state.wait(channelRoute("2").key, 102)).toBe(0)
    expect(state.wait(channelRoute("3").key, 102)).toBe(1101)
})

test("learning a new alias at capacity sweeps expired aliases before evicting live entries", () => {
    const state = new RateLimits()
    for (let index = 1; index <= 100; index++) {
        state.observe(state.begin(channelRoute(String(index))), limited("account-wide", 10), 0)
    }
    for (let index = 101; index <= 2048; index++) {
        state.observe(state.begin(channelRoute(String(index))), limited("account-wide", 10), 200_000)
    }
    expect(state.inspect().aliases).toBe(2048)

    // At 350_000 ms, entries 1..100 have passed the 300_000 ms idle window while 101..2048 are still live
    state.observe(state.begin(channelRoute("2049")), limited("account-wide", 0), 350_000)
    expect(state.inspect().aliases).toBe(1949)
    expect(state.wait(channelRoute("101").key, 350_001)).toBe(351_000)
    expect(state.wait(channelRoute("2048").key, 350_001)).toBe(351_000)
    expect(state.wait(channelRoute("1").key, 350_001)).toBe(0)
})

test("stream_key templates partition rate limits per stream without triggering client-wide overflow", () => {
    for (const [template, method, suffix] of [
        ["channel:stream:update::stream_key", "PATCH", "stream"],
        ["channel:stream:preview:get::stream_key", "GET", "preview"],
        ["channel:stream:preview:post::stream_key", "POST", "preview"],
        ["channel:stream:preview:upload_url::stream_key", "POST", "preview/upload-url"],
        ["channel:stream:preview:delete::stream_key", "DELETE", "preview"],
    ] as const) {
        const state = new RateLimits()
        const firstEncoded = rateRoute(method, `/streams/20%3A30%3A100/${suffix}`, "streams")
        const firstRaw = rateRoute(method, `/streams/20:30:100/${suffix}`, "streams")
        const second = rateRoute(method, `/streams/20%3A30%3A200/${suffix}`, "streams")
        const unrelated = channelRoute("99")

        expect(firstEncoded.parameters.stream_key).toBe("20:30:100")
        expect(firstRaw.parameters.stream_key).toBe("20:30:100")
        expect(firstEncoded.key).not.toContain("20:30:100")

        const target = state.observe(state.begin(firstEncoded), limited(template, 0), 0)
        expect(target).not.toBe("overflow")
        expect(state.observe(state.begin(second), limited(template, 10), 0)).not.toBe("overflow")

        expect(state.wait(firstEncoded.key, 1)).toBe(1000)
        expect(state.wait(firstRaw.key, 1)).toBe(1000)
        expect(state.wait(second.key, 1)).toBe(0)
        expect(state.wait(unrelated.key, 1)).toBe(0)
    }
})

/** Admit and send one request as admission does, so its answer can add capacity */
function sent(state: RateLimits, route: ReturnType<typeof channelRoute>, now: number) {
    const reservation = {}
    state.reserve(route.key, now)
    state.depart(route.key, reservation)
    return { attempt: state.begin(route, undefined, reservation), reservation }
}
/** How many requests the route may send before it waits */
function spendable(state: RateLimits, route: ReturnType<typeof channelRoute>, now: number) {
    let count = 0
    while (count < 50 && state.wait(route.key, now) === 0) {
        state.reserve(route.key, now)
        count++
    }
    return count
}

test("an answer adds capacity less every request that Fluxer may have counted after it", () => {
    const route = channelRoute("20")
    const answer = (remaining: number, limit = 10) =>
        limited("channel:message:read::channel_id", remaining, { limit, resetAfter: 10 })
    const learned = (remaining: number) => {
        const state = new RateLimits()
        state.observe(sent(state, route, 0).attempt, answer(remaining), 0)
        return state
    }

    const later = learned(1)
    const first = sent(later, route, 0)
    // The later request is not in the first answer yet
    sent(later, channelRoute("20", "POST"), 0)
    later.observe(first.attempt, answer(6), 1)
    expect(spendable(later, route, 2)).toBe(5)

    // Fluxer counted the second request first, and the answers arrived in the opposite order
    const crossed = learned(2)
    const older = sent(crossed, route, 0)
    const newer = sent(crossed, route, 0)
    crossed.observe(older.attempt, answer(4), 1)
    crossed.observe(newer.attempt, answer(5), 2)
    expect(spendable(crossed, route, 3)).toBe(4)

    // A request that ended without an answer may have been counted
    const lost = learned(2)
    const answered = sent(lost, route, 0)
    lost.land(sent(lost, route, 0).reservation)
    lost.observe(answered.attempt, answer(5), 1)
    expect(spendable(lost, route, 2)).toBe(4)
    // One sent after that loss reports what is left including it
    const afterLoss = learned(2)
    afterLoss.land(sent(afterLoss, route, 0).reservation)
    afterLoss.observe(sent(afterLoss, route, 0).attempt, answer(5), 1)
    expect(spendable(afterLoss, route, 2)).toBe(5)

    // Another limit, an answer without a limit and a bucket this SDK version does not know never add capacity
    for (const response of [answer(8, 20), limited("channel:message:read::channel_id", 8, { resetAfter: 10 })]) {
        const state = learned(2)
        state.observe(sent(state, route, 0).attempt, response, 1)
        expect(spendable(state, route, 2)).toBe(1)
    }
    const unknown = new RateLimits()
    const future = (remaining: number) => limited("future-template", remaining, { limit: 10, resetAfter: 10 })
    unknown.observe(sent(unknown, route, 0).attempt, future(2), 0)
    unknown.observe(sent(unknown, route, 0).attempt, future(8), 1)
    expect(spendable(unknown, route, 2)).toBe(1)
})

test("a lost request that used the last free request costs one refill instead of the full reset", () => {
    const route = channelRoute("20")
    const state = new RateLimits()
    const answer = (remaining: number, resetAfter: number) =>
        limited("channel:message:read::channel_id", remaining, { limit: 10, resetAfter })
    state.observe(sent(state, route, 0).attempt, answer(1, 9), 0)
    state.land(sent(state, route, 0).reservation)
    expect(state.wait(route.key, 1)).toBe(1_000)
    // One request tests the refill, and the others wait for its answer
    const probe = sent(state, route, 1_000)
    expect(state.wait(route.key, 1_000)).toBeGreaterThan(1_000)
    state.observe(probe.attempt, answer(2, 8), 1_001)
    expect(spendable(state, route, 1_002)).toBe(2)
})

test("a depleted bucket reopens only after its known refill time, and never for the request that tests it", () => {
    const route = channelRoute("20")
    const answer = (remaining: number) =>
        limited("channel:message:read::channel_id", remaining, { limit: 4, resetAfter: 4 })
    const depleted = () => {
        const state = new RateLimits()
        const spent = sent(state, route, 0)
        const slow = [sent(state, route, 0), sent(state, route, 0)]
        state.observe(spent.attempt, answer(0), 0)
        return { state, slow }
    }
    // Requests in flight when the bucket was empty say nothing about later capacity, and can take the first refill
    const early = depleted()
    early.state.observe(early.slow[0]!.attempt, answer(3), 500)
    expect(early.state.wait(route.key, 500)).toBe(Math.ceil(4000 / 3))

    const probing = depleted()
    const probe = sent(probing.state, route, 1400)
    const other = sent(probing.state, channelRoute("20", "POST"), 1400)
    // Fluxer may still count the two slow requests and the probe after this one, so all three free requests are spoken for
    probing.state.observe(other.attempt, answer(3), 1401)
    expect(probing.state.wait(route.key, 1402)).toBeGreaterThan(1402)
    probing.state.observe(probe.attempt, answer(3), 1403)
    expect(spendable(probing.state, route, 1404)).toBe(1)
})

test("answers reopen a bucket while the request that tests it waits for its own answer", () => {
    const route = channelRoute("20")
    const state = new RateLimits()
    const answer = (remaining: number, resetAfter: number) =>
        limited("channel:message:read::channel_id", remaining, { limit: 10, resetAfter })
    state.observe(sent(state, route, 0).attempt, answer(1, 9), 0)
    // After a quiet time the known count is out of date. It allows one request, and another one tests the refill
    const known = sent(state, route, 5_000)
    const probe = sent(state, route, 5_000)
    expect(state.wait(route.key, 5_000)).toBeGreaterThan(5_000)
    state.observe(known.attempt, answer(6, 5), 5_050)
    // One of the six free requests belongs to the probe, whose answer takes seconds
    expect(spendable(state, route, 5_051)).toBe(5)
    state.observe(probe.attempt, answer(5, 5), 8_000)
    expect(state.inspect().flights).toBe(0)
})

test("a test request without an answer holds the others for one refill, and its loss moves the full reset back", () => {
    const route = channelRoute("20")
    const state = new RateLimits()
    const answer = (remaining: number) =>
        limited("channel:message:read::channel_id", remaining, { limit: 5, resetAfter: 10 })
    const refillMs = 2_500
    const test = (now: number) => {
        const reservation: { finish?: (now: number) => void } = {}
        expect(state.wait(route.key, now - 1), `just before ${now}`).toBe(now)
        expect(state.wait(route.key, now), `at ${now}`).toBe(0)
        state.reserve(route.key, now, reservation)
        state.depart(route.key, reservation)
        const attempt = state.begin(route, undefined, reservation)
        expect(state.wait(route.key, now), `after ${now}`).toBe(now + refillMs)
        const end = (at: number) => {
            reservation.finish!(at)
            state.land(reservation)
        }
        return { attempt, end }
    }
    state.observe(sent(state, route, 0).attempt, answer(0), 0)
    const slow = test(2_000)
    // Fluxer counts every lost test, so far past the reset that the last answer named it still has room for one per refill
    let now = 2_000 + refillMs
    for (; now < 40_000; now += refillMs) test(now).end(now)
    // The first answer that proves free requests ends that, less the slow one that is still on its way
    state.observe(sent(state, route, now).attempt, answer(4), now + 1)
    expect(spendable(state, route, now + 1)).toBe(3)
    state.observe(slow.attempt, answer(0), now + 2)
    slow.end(now + 2)
    expect(state.inspect().flights).toBe(0)
})

test("delayed positive capacity cannot discard a known refill time or override its response", () => {
    const route = channelRoute("20")
    const state = new RateLimits()
    const headers = (remaining: number) =>
        limited("channel:message:read::channel_id", remaining, { limit: 10, resetAfter: 2 })
    const earlier = state.begin(route)
    const delayed = state.begin(route)
    state.observe(state.begin(route), headers(0), 1000)
    state.observe(earlier, headers(3), 1010)
    expect(state.wait(route.key, 1010)).toBe(1200)
    state.reserve(route.key, 1200)
    const refill = state.begin(route)
    state.observe(delayed, headers(0), 1210)
    expect(state.wait(route.key, 1211)).toBeGreaterThan(0)
    state.observe(refill, headers(5), 1220)
    expect(state.wait(route.key, 1221)).toBe(0)
})
