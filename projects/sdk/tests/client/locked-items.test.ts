import { Effect, Exit, Scope } from "effect"
import { expect, onTestFinished, test, vi } from "vitest"
import type { Observation } from "../../src/index.js"
import type { RateLimitReport } from "../../src/rate-limit-coordinator.js"
import {
    createTestClient as createDefaultTestClient,
    type TestClientOptions,
    type TestResponse,
} from "../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../src/effect-testing.js"
import { modes, type Mode } from "../support/both-apis.js"
import { fakeHostTime, hostTurnsUntil, outcome } from "../support/client-clock.js"

// Fluxer answers a change to an item that another change holds with HTTP 429, RESOURCE_LOCKED, Retry-After 1 and no
// rate-limit headers (channel/utils/RetryingLock.ts in fluxer_api/src/api at dceea4e2)
const locked = { status: 429, headers: { "retry-after": "1" }, body: { code: "RESOURCE_LOCKED", retry_after: 1 } }

async function open(mode: Mode, options: TestClientOptions = {}) {
    fakeHostTime()
    if (mode === "default") {
        const api = createDefaultTestClient(options)
        onTestFinished(() => api.shutdown())
        return api
    }
    const scope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    return Effect.runPromise(createNativeTestClient(options as never).pipe(Scope.provide(scope)))
}

test.each(modes)("%s: a locked item holds only the request that met it", async (mode) => {
    const observations: Observation[] = []
    const reports: RateLimitReport[] = []
    const api = await open(mode, {
        observe: (observation) => void observations.push(observation),
        rest: {
            rateLimitCoordinator: {
                acquire: async () => ({ delayMs: 0 }),
                report: async (report) => void reports.push(report),
            },
        },
    })
    let attempts = 0
    const edits = api.rest.respond("PUT /channels/20/permissions/7", () =>
        ++attempts <= 4 ? locked : { status: 204, body: undefined },
    )
    api.rest.respond("POST /channels/:id/typing", { status: 204, body: undefined })
    const edit = outcome(
        api.client.rest.request({
            method: "PUT",
            path: "/channels/20/permissions/7",
            body: { type: 0, allow: "0", deny: "0" },
        }),
    )
    for (let refusal = 1; refusal <= 4; refusal++) {
        await hostTurnsUntil(() => observations.filter(({ type }) => type === "rateLimit").length === refusal)
        expect(edits.requests()).toHaveLength(refusal)
        // Other channels, and the same channel's other routes, go on without any time passing
        for (const channel of ["20", "30", "31"])
            expect(await outcome(api.client.messages.typing(channel))).toEqual({ value: undefined })
        expect(api.client.diagnostics().rest.rateLimitHold).toBeNull()
        await vi.advanceTimersByTimeAsync(999)
        expect(edits.requests()).toHaveLength(refusal)
        await vi.advanceTimersByTimeAsync(1)
    }
    expect(await edit).toHaveProperty("value")
    expect(edits.requests()).toHaveLength(5)
    const waits = observations.filter((entry) => entry.type === "rateLimit")
    expect(waits).toHaveLength(4)
    for (const wait of waits) expect(wait).toMatchObject({ waitMs: 1_000, global: false, pause: "bucket" })
    // A coordinator would hold the whole bucket for every host if it received the wait
    const refusals = reports.filter(({ status }) => status === 429)
    expect(refusals).toHaveLength(4)
    for (const report of refusals) expect(report).not.toHaveProperty("retryAfterMs")
})

// Fluxer locks the source message only after it stored the new thread (createFromMessage in
// channel/services/thread/ThreadCreationService.ts) and after it purged a deleted one (ThreadModifyService.ts)
test.each(modes)("%s: a refusal after a lock that follows the change leaves the outcome unknown", async (mode) => {
    const api = await open(mode)
    const source = api.fixtures.message()
    const threads = `POST /channels/${source.channel_id}/messages/${source.id}/threads`
    const target = { id: source.id, channelId: source.channel_id }
    /** Run one operation against these answers in order, passing the second that a locked item asks for */
    const run = async <T>(route: string, answers: readonly TestResponse[], operation: () => Promise<T>) => {
        const left = [...answers]
        api.rest.respond(route, () => left.shift()!)
        const result = operation()
        await vi.advanceTimersByTimeAsync(1_000)
        expect(left).toEqual([])
        return result
    }
    const create = (options?: { readonly timeoutMs: number }) =>
        outcome(api.client.threads.createFromMessage(target, { name: "Discussion" }, options))
    const exists = { status: 400, body: { code: "THREAD_ALREADY_CREATED_FOR_MESSAGE" } }

    expect(await run(threads, [locked, exists], create)).toMatchObject({
        error: { status: 400, outcome: "unknown", apiError: { code: "threadAlreadyCreated" } },
    })
    // The retry would start after this deadline
    expect(await run(threads, [locked], () => create({ timeoutMs: 500 }))).toMatchObject({
        error: { reason: "rateLimit", outcome: "unknown", retryAfterMs: 1_000 },
    })
    const gone = { status: 404, body: { code: "UNKNOWN_CHANNEL" } }
    expect(
        await run("DELETE /channels/60", [locked, gone], () => outcome(api.client.channels.delete("60"))),
    ).toMatchObject({ error: { reason: "notFound", outcome: "unknown" } })

    // Without the lock, and on routes that lock first, a refusal still means that nothing changed
    expect(await run(threads, [exists], create)).toMatchObject({ error: { status: 400, outcome: "rejected" } })
    const forbidden = { status: 403, body: { code: "MISSING_PERMISSIONS" } }
    expect(
        await run("PATCH /channels/20/messages/10", [locked, forbidden], () =>
            outcome(api.client.messages.edit({ id: "10", channelId: "20" }, "changed")),
        ),
    ).toMatchObject({ error: { status: 403, outcome: "rejected" } })

    // The retry still succeeds when the lock came before the change
    const created = { status: 201, body: api.fixtures.thread({ id: source.id }) }
    expect(await run(threads, [locked, created], create)).toMatchObject({ value: { id: source.id } })
})
