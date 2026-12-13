import { Effect, Exit, Scope } from "effect"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { ConfigurationError, createClient, type Observation } from "../../src/index.js"
import { createMetricsObserver } from "../../src/otel.js"
import { createTestClient } from "../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../src/effect-testing.js"
import { modes, type Mode } from "../support/both-apis.js"
import { sdkClock } from "../support/client-clock.js"
import { settle } from "../support/settle.js"

afterEach(() => {
    vi.restoreAllMocks()
})

/**
 * One test client per API style that records observations, with the calls these tests need as promises.
 * Handlers fail by throwing in the default API and by failing their Effect in the native API
 */
async function open(mode: Mode, observe: (observation: Observation) => void) {
    if (mode === "default") {
        const test = createTestClient({ observe })
        onTestFinished(() => test.shutdown().catch(() => undefined))
        return {
            test,
            ready: () => test.ready(),
            emit: async (type: string, payload: unknown) => test.emit(type, payload),
            disconnect: async (endSession: boolean) => test.disconnect({ endSession }),
            send: (channelId: string) => settle(test.client.messages.send(channelId, "hello")),
            onTyping: async (fail: boolean) =>
                void test.client.on(
                    "typingStart",
                    () => {
                        if (fail) throw new TypeError("handler failed")
                    },
                    { onError: () => undefined },
                ),
        }
    }
    const scope = Scope.makeUnsafe()
    onTestFinished(async () => void (await Effect.runPromiseExit(Scope.close(scope, Exit.void))))
    const test = await Effect.runPromise(createNativeTestClient({ observe }).pipe(Scope.provide(scope)))
    return {
        test,
        ready: () => Effect.runPromise(test.ready()),
        emit: (type: string, payload: unknown) => Effect.runPromise(test.emit(type, payload)),
        disconnect: (endSession: boolean) => Effect.runPromise(test.disconnect({ endSession })),
        send: (channelId: string) => settle(test.client.messages.send(channelId, "hello")),
        onTyping: async (fail: boolean) =>
            void (await Effect.runPromise(
                test.client
                    .on("typingStart", () => (fail ? Effect.fail(new TypeError("handler failed")) : Effect.void), {
                        onError: () => Effect.void,
                    })
                    .pipe(Scope.provide(scope)),
            )),
    }
}

const typing = { channel_id: "20", user_id: "30", timestamp: 1 }

describe.each(modes)("%s observer", (mode) => {
    test("REST attempts report their route template, status and attempt, and a rate-limit wait reports its delay", async () => {
        const clock = sdkClock()
        const observations: Observation[] = []
        const driver = await open(mode, (observation) => void observations.push(observation))
        let calls = 0
        driver.test.rest.respond("POST /channels/:id/messages", () =>
            ++calls === 1
                ? {
                      status: 429,
                      body: { message: "Slow down", code: "RATE_LIMITED", retry_after: 0.02, global: false },
                  }
                : { body: driver.test.fixtures.message({ content: "hello" }) },
        )
        const sending = driver.send(driver.test.fixtures.ids.channel)
        await clock.waiting(20)
        expect(observations.some((item) => item.type === "restOperation")).toBe(false)
        await clock.advance(20)
        await sending
        const operations = observations.filter((item) => item.type === "restOperation")
        expect(operations).toEqual([
            { type: "restOperation", method: "POST", route: "/channels/:id/messages", outcome: "success" },
        ])
        expect(Object.isFrozen(operations[0])).toBe(true)
        const rest = observations.filter((observation) => observation.type === "rest")
        expect(rest).toEqual([
            expect.objectContaining({ method: "POST", route: "/channels/:id/messages", status: 429, attempt: 1 }),
            expect.objectContaining({ method: "POST", route: "/channels/:id/messages", status: 200, attempt: 2 }),
        ])
        expect(rest.every((observation) => Object.isFrozen(observation))).toBe(true)
        expect(observations).toContainEqual({
            type: "rateLimit",
            method: "POST",
            route: "/channels/:id/messages",
            waitMs: 20,
            global: false,
            pause: "bucket",
            retryAfterSeconds: 0.02,
            bodyGlobal: false,
        })
        // Observations carry route templates, never the resource IDs of the request
        expect(JSON.stringify(observations)).not.toContain(driver.test.fixtures.ids.channel)
    })

    test.each([
        { status: 200, outcome: "unknown" },
        { status: 503, outcome: "unknown" },
        { status: 403, outcome: "rejected" },
    ])("a send that fails with HTTP $status records $outcome", async ({ status, outcome }) => {
        const metrics = createMetricsObserver()
        const driver = await open(mode, metrics.observe)
        const channel = driver.test.fixtures.ids.channel
        driver.test.rest.respond("POST /channels/:id/messages", { status, body: { content: "private" } })
        await expect(driver.send(channel)).rejects.toMatchObject({ status, outcome })
        const { requests, operations } = metrics.snapshot().rest
        const labels = { method: "POST", route: "/channels/:id/messages" }
        expect(requests).toEqual([{ labels: { ...labels, status: String(status) }, value: 1 }])
        expect(operations).toEqual([{ labels: { ...labels, outcome }, value: 1 }])
    })

    test.each(["timeout", "cancelled"])("a held send reports one %s outcome after cleanup", async (outcome) => {
        const clock = sdkClock()
        const observations: Observation[] = []
        const driver = await open(mode, (item) => void observations.push(item))
        const gate = driver.test.rest.hold("POST /channels/:id/messages")
        const controller = new AbortController()
        const { signal } = controller
        const operation = driver.test.client.messages.send(driver.test.fixtures.ids.channel, "hello", {
            timeoutMs: 100,
            ...(mode === "default" ? { signal } : {}),
        })
        const sending = Effect.isEffect(operation) ? Effect.runPromiseExit(operation, { signal }) : operation
        await settle(gate.request)
        if (outcome === "timeout") await clock.advance(100)
        else controller.abort()
        await sending
        expect(observations.filter((item) => item.type === "restOperation")).toEqual([
            { type: "restOperation", method: "POST", route: "/channels/:id/messages", outcome },
        ])
    })

    test("a failed conversation open leaves the direct message undispatched", async () => {
        const metrics = createMetricsObserver()
        const { test } = await open(mode, metrics.observe)
        test.rest.respond("POST /users/@me/channels", { status: 403 })
        await expect(settle(test.client.directMessages.send("30", "private"))).rejects.toMatchObject({
            outcome: "notDispatched",
        })
        expect(metrics.snapshot().rest.operations).toEqual([
            { labels: { method: "POST", route: "/channels/:id/messages", outcome: "notDispatched" }, value: 1 },
        ])
    })

    test("handler invocations report their duration and outcome, with the failure's error name", async () => {
        const observations: Observation[] = []
        const driver = await open(mode, (observation) => void observations.push(observation))
        await driver.onTyping(false)
        await driver.onTyping(true)
        await driver.ready()
        await driver.emit("TYPING_START", typing)
        await vi.waitFor(() => expect(observations.filter((item) => item.type === "handler")).toHaveLength(2))
        const handlers = observations.filter((observation) => observation.type === "handler")
        expect(handlers).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ event: "typingStart", shardId: 0, outcome: "success" }),
                expect.objectContaining({
                    event: "typingStart",
                    shardId: 0,
                    outcome: "failure",
                    errorName: "TypeError",
                }),
            ]),
        )
        for (const handler of handlers) expect(handler.durationMs).toBeGreaterThanOrEqual(0)
    })

    test.each(["resume", "newSession"])("a %s recovery measures the entire outage once", async (modeAfterLoss) => {
        const clock = sdkClock()
        const observations: Observation[] = []
        const driver = await open(mode, (observation) => void observations.push(observation))
        await driver.ready()
        await clock.advance(125)
        const disconnectedAt = clock.now()
        await driver.disconnect(modeAfterLoss === "newSession")
        // With the jitter at 0.5, the first recovery waits 500 ms
        await clock.waiting(500)
        await clock.advance(500)
        if (modeAfterLoss === "newSession") {
            // The first Resume was refused. The second attempt starts a new session
            await clock.waiting(1_000)
            await clock.advance(1_000)
        }
        await vi.waitFor(() => expect(driver.test.client.state).toBe("Connected"))
        expect(observations.filter((item) => item.type === "resume" || item.type === "newSession")).toEqual([
            { type: modeAfterLoss, shardId: 0, outageMs: clock.now() - disconnectedAt },
        ])
        expect(observations).toContainEqual({ type: "reconnect", shardId: 0 })
    })

    test("a throwing observer is counted as an output failure without changing the request outcome", async () => {
        const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
        const driver = await open(mode, () => {
            throw new Error("observer failed")
        })
        driver.test.rest.respond("POST /channels/:id/messages", { body: driver.test.fixtures.message() })
        await driver.send(driver.test.fixtures.ids.channel)
        expect(driver.test.client.diagnostics().counters.sinkFailures).toBeGreaterThan(0)
        const reports = stderr.mock.calls
            .map(([text]) => String(text))
            .filter((text) => text.includes("observer failed"))
        expect(reports).toHaveLength(1)
        // A throwing observer is no fault of the log output, so the report must not blame it alone
        expect(reports[0]).toContain("diagnostics output failed")
        expect(reports[0]).toContain("the observe callback")
    })
})

test("final operation labels never copy caller-defined path segments or queries", async () => {
    const metrics = createMetricsObserver()
    await using test = createTestClient({ observe: metrics.observe })
    test.rest.respond("GET /accounts/:name", { body: {} })
    await settle(test.client.rest.request({ method: "GET", path: "/accounts/private", query: { key: "secret" } }))
    expect(metrics.snapshot().rest.operations).toEqual([
        { labels: { method: "GET", route: "/:custom", outcome: "success" }, value: 1 },
    ])
})

test("a non-function observe option fails creation with ConfigurationError", () => {
    expect(() => createClient({ token: "fixture-token-value", observe: "metrics" as never })).toThrow(
        expect.objectContaining({ _tag: "ConfigurationError", field: "observe" }),
    )
    expect(() => createClient({ token: "fixture-token-value", observe: {} as never })).toThrow(ConfigurationError)
})
