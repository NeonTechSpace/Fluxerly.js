import { setImmediate as turn } from "node:timers/promises"
import { Cause, Effect, Exit, Scope } from "effect"
import { afterEach, expect, test, vi } from "vitest"
import {
    CancelledError,
    createClient,
    createWebhookClient,
    type Client as DefaultClient,
    type LogRecord,
    type SdkDefect,
} from "../../../src/index.js"
import {
    createClient as createNative,
    createWebhookClient as createNativeWebhook,
    type Client as NativeClient,
} from "../../../src/effect.js"
import { modes, setup, type Mode } from "../../support/both-apis.js"
import { settle } from "../../support/settle.js"
import { expectDefect, expectThrown } from "../defects.js"

const selected = "https://community.example"
const redirected = "https://discovery.community.example"

const document = (overrides: Record<string, unknown> = {}) => ({
    api_code_version: 7,
    endpoints: {
        api_public: "https://api.community.example/root",
        // Third-party clients must use api_public, not the first-party api_client endpoint
        api_client: "http://first-party.community.example/private",
        gateway: "wss://gateway.community.example/socket",
        media: "https://media.community.example",
        static_cdn: "https://static.community.example",
        webapp: "https://app.community.example",
        invite: "https://join.community.example",
    },
    features: { presigned_attachment_uploads: false },
    ...overrides,
})

/** Create a client for one API style with a selected instance, or hosted defaults for null */
function client(
    mode: Mode,
    selection: { readonly url: string; readonly allowInsecure?: boolean } | null = { url: selected },
) {
    return setup(mode, selection ? { instance: selection } : {})
}

function heldDiscovery() {
    let markRequest!: () => void
    const requestStarted = new Promise<void>((resolve) => {
        markRequest = resolve
    })
    let markCleanup!: () => void
    const cleanupStarted = new Promise<void>((resolve) => {
        markCleanup = resolve
    })
    let resolveResponse: ((response: Response) => void) | undefined
    let rejectResponse: ((reason: unknown) => void) | undefined
    let aborts = 0
    return {
        fetch: vi.fn(
            (_url: string, init: RequestInit) =>
                new Promise<Response>((resolve, reject) => {
                    resolveResponse = resolve
                    rejectResponse = reject
                    const abort = () => {
                        markCleanup()
                        if (!init.signal?.aborted) return
                        // The owner must wait until this test-owned request settles after abort
                        aborts += 1
                    }
                    if (init.signal?.aborted) abort()
                    else init.signal?.addEventListener("abort", abort, { once: true })
                    markRequest()
                }),
        ),
        requestStarted,
        cleanupStarted,
        releaseCleanup: () => rejectResponse!(undefined),
        complete: () => resolveResponse!(Response.json(document())),
        get aborts() {
            return aborts
        },
    }
}

afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.restoreAllMocks()
})

test.each(modes)(
    "%s follows only unauthenticated well-known bootstrap redirects and freezes one pure result",
    async (mode) => {
        const requests: { readonly url: string; readonly init: RequestInit }[] = []
        vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
            requests.push({ url, init })
            return url === `${selected}/.well-known/fluxer`
                ? new Response(null, {
                      status: 308,
                      headers: { location: `${redirected}/.well-known/fluxer` },
                  })
                : Response.json(document())
        })
        const value = await client(mode)
        const resolved = await settle(value.instance.resolve())
        const again = await settle(value.instance.resolve())

        expect(again).toBe(resolved)
        expect(requests).toHaveLength(2)
        expect(requests.map((request) => request.url)).toEqual([
            `${selected}/.well-known/fluxer`,
            `${redirected}/.well-known/fluxer`,
        ])
        for (const request of requests) {
            expect(request.init.redirect).toBe("manual")
            expect([...new Headers(request.init.headers).keys()]).toEqual(["user-agent"])
            expect(request.init.method).toBe("GET")
        }
        expect(resolved).toMatchObject({
            apiCodeVersion: 7,
            endpoints: {
                apiPublic: "https://api.community.example/root",
                gateway: "wss://gateway.community.example/socket",
                media: "https://media.community.example",
                staticCdn: "https://static.community.example",
                webapp: "https://app.community.example",
                invite: "https://join.community.example",
            },
            presignedAttachmentUploads: false,
            proxyAttachmentsThroughApi: false,
        })
        expect(Object.isFrozen(resolved) && Object.isFrozen(resolved.endpoints)).toBe(true)
        expect(resolved.assets.defaultAvatar("0")).toBe("https://static.community.example/avatars/0.png")
        expect(resolved.assets.emoji({ id: "1", animated: false })).toBe(
            "https://media.community.example/emojis/1.webp",
        )
        expect(resolved.links.channel({ id: "2" })).toBe("https://app.community.example/channels/@me/2")
        expect(resolved.links.installation("3")).toBe(
            "https://app.community.example/oauth2/authorize?client_id=3&scope=bot",
        )
        expect(expectThrown(() => resolved.links.channel({ id: "02" }))).toMatchObject({
            _tag: "HelperError",
            operation: "links.channel",
            reason: "id",
        })
        expect(expectThrown(() => resolved.assets.defaultAvatar("02"))).toMatchObject({
            _tag: "AssetUrlError",
            operation: "assets.defaultAvatar",
            reason: "id",
        })
        expect(requests).toHaveLength(2)
    },
)

test.each(modes)(
    "%s resolves an instance saved under Fluxer's former fluxer.app name through its bootstrap redirect without credentials",
    async (mode) => {
        const requests: { readonly url: string; readonly init: RequestInit }[] = []
        // Fluxer answers the former name's discovery with a 308 to api.fluxer.app, which serves the document
        vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
            requests.push({ url, init })
            return url === "https://fluxer.app/.well-known/fluxer"
                ? new Response(null, {
                      status: 308,
                      headers: { location: "https://api.fluxer.app/.well-known/fluxer" },
                  })
                : Response.json(document())
        })
        const value = await client(mode, { url: "https://fluxer.app" })
        expect((await settle(value.instance.resolve())).apiCodeVersion).toBe(7)
        expect(requests.map((request) => request.url)).toEqual([
            "https://fluxer.app/.well-known/fluxer",
            "https://api.fluxer.app/.well-known/fluxer",
        ])
        expect(
            requests.every(
                (request) =>
                    request.init.method === "GET" &&
                    request.init.redirect === "manual" &&
                    [...new Headers(request.init.headers).keys()].join() === "user-agent",
            ),
        ).toBe(true)
    },
)

test.each(modes)("%s retries a failed discovery instead of caching its failure", async (mode) => {
    let attempts = 0
    vi.stubGlobal("fetch", async () => {
        attempts += 1
        return attempts === 1 ? Response.json({}) : Response.json(document())
    })
    const value = await client(mode)
    await expect(settle(value.instance.resolve())).rejects.toMatchObject({
        _tag: "ConnectionError",
        reason: "protocol",
    })
    expect((await settle(value.instance.resolve())).apiCodeVersion).toBe(7)
    expect(attempts).toBe(2)
})

test.each(modes)("%s rejects an oversized selected-instance document", async (mode) => {
    vi.stubGlobal(
        "fetch",
        async () =>
            new Response(
                new ReadableStream({
                    start(controller) {
                        controller.enqueue(new Uint8Array(1_048_577))
                    },
                }),
            ),
    )
    const value = await client(mode)
    await expect(settle(value.instance.resolve())).rejects.toMatchObject({
        _tag: "ConnectionError",
        reason: "protocol",
    })
})

for (const status of [200, 429])
    test.each(modes)(
        `%s retains bounded discovery failure as a defect beside both reader cleanup defects for HTTP ${status}`,
        async (mode) => {
            const cancellation = new Error("reader cancellation marker")
            const release = new Error("reader release marker")
            const reader = {
                read: vi.fn(async () => ({ done: false, value: new Uint8Array(1_048_577) })),
                cancel: vi.fn(async () => {
                    throw cancellation
                }),
                releaseLock: vi.fn(() => {
                    throw release
                }),
            }
            vi.stubGlobal("fetch", async () => ({
                status,
                ok: status === 200,
                bodyUsed: true,
                headers: new Headers({ "retry-after": "2" }),
                body: { getReader: () => reader },
            }))
            const value = await client(mode)
            const expected =
                status === 200
                    ? { _tag: "ConnectionError", reason: "protocol", status: 200 }
                    : { _tag: "RateLimitError", retryAfterMs: 2000 }
            // Effect turns a typed failure beside a defect into a defect that keeps its value
            if (mode === "default") {
                const error = await Promise.resolve((value as DefaultClient).instance.resolve()).catch(
                    (error: unknown) => error,
                )
                expect(error).toMatchObject({
                    name: "SdkDefect",
                    reasons: [
                        { kind: "Defect", defect: expect.objectContaining(expected) },
                        { kind: "Defect", defect: expect.any(AggregateError) },
                    ],
                })
                const defect = (error as SdkDefect).reasons[1]
                if (defect?.kind === "Defect")
                    expect((defect.defect as AggregateError).errors).toEqual([cancellation, release])
            } else {
                const exit = await Effect.runPromiseExit((value as NativeClient).instance.resolve())
                expect(Exit.isFailure(exit)).toBe(true)
                if (Exit.isFailure(exit)) {
                    expect(exit.cause.reasons).toEqual([
                        expect.objectContaining({ _tag: "Die", defect: expect.objectContaining(expected) }),
                        expect.objectContaining({ _tag: "Die", defect: expect.any(AggregateError) }),
                    ])
                    const defect = exit.cause.reasons[1]
                    if (defect?._tag === "Die")
                        expect((defect.defect as AggregateError).errors).toEqual([cancellation, release])
                }
            }
            expect(reader.read).toHaveBeenCalledTimes(1)
            expect(reader.cancel).toHaveBeenCalledTimes(1)
            expect(reader.releaseLock).toHaveBeenCalledTimes(1)
        },
    )

// A connection reset errors the body stream, so release must not cancel it again and report that as a cleanup defect.
// A rate-limited discovery whose body is lost still holds later discovery for its Retry-After
for (const status of [200, 429])
    test.each(modes)(`%s classifies a discovery body reset after HTTP ${status} as a typed failure`, async (mode) => {
        let requests = 0
        vi.stubGlobal("fetch", async () => {
            requests += 1
            let sent = false
            const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (sent) return controller.error(Object.assign(new Error("socket reset"), { code: "ECONNRESET" }))
                    sent = true
                    controller.enqueue(new TextEncoder().encode("{"))
                },
            })
            return new Response(body, { status, headers: { "retry-after": "5" } })
        })
        const value = await client(mode)
        const expected =
            status === 200
                ? { _tag: "ConnectionError", reason: "network", details: { transportCode: "ECONNRESET" } }
                : { _tag: "RateLimitError", retryAfterMs: 5000 }
        await expect(settle(value.instance.resolve())).rejects.toMatchObject(expected)
        await expect(settle(value.instance.resolve())).rejects.toMatchObject(
            status === 200 ? expected : { _tag: "RateLimitError" },
        )
        expect(requests).toBe(status === 200 ? 2 : 1)
    })

test.each(modes)("%s keeps cancellation and response-cleanup defects together", async (mode) => {
    let entered!: () => void
    const enteredFetch = new Promise<void>((resolve) => {
        entered = resolve
    })
    vi.stubGlobal("fetch", async () => {
        entered()
        return new Response(
            new ReadableStream({
                cancel: () => {
                    throw new Error("fixture response cleanup defect")
                },
            }),
        )
    })
    const value = await client(mode)
    const controller = new AbortController()
    if (mode === "default") {
        const pending = value.instance.resolve({ signal: controller.signal })
        await enteredFetch
        controller.abort()
        await expect(settle(pending)).rejects.toMatchObject({
            name: "SdkDefect",
            operation: "instance.resolve",
            reasons: expect.arrayContaining([{ kind: "Interruption" }, expect.objectContaining({ kind: "Defect" })]),
        })
        return
    }
    const pending = Effect.runPromiseExit((value as NativeClient).instance.resolve(), { signal: controller.signal })
    await enteredFetch
    controller.abort()
    const exit = await pending
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
        expect(Cause.hasInterrupts(exit.cause)).toBe(true)
        expect(Cause.hasDies(exit.cause)).toBe(true)
    }
})

test.each(modes)(
    "%s defaults only an undefined instance deadline and rejects malformed options before fetch",
    async (mode) => {
        const fetch = vi.fn(async () => Response.json(document()))
        vi.stubGlobal("fetch", fetch)
        const value = await client(mode)
        const malformed = [null, 1, { timeoutMs: 0 }, { timeoutMs: null }, { timeoutMs: "soon" }, { unexpected: true }]
        for (const options of malformed) {
            if (mode === "default") {
                const result = await (value as DefaultClient).instance.resolve(options as never)
                expect(result.isErr() && result.error).toMatchObject({ _tag: "ConfigurationError", field: "timeoutMs" })
            } else {
                const exit = await Effect.runPromiseExit((value as NativeClient).instance.resolve(options as never))
                expect(Exit.isFailure(exit)).toBe(true)
                if (Exit.isFailure(exit)) {
                    const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
                    expect(failure?._tag === "Fail" && failure.error).toMatchObject({
                        _tag: "ConfigurationError",
                        field: "timeoutMs",
                    })
                }
            }
        }
        expect(fetch).not.toHaveBeenCalled()
        if (mode === "default") {
            const signal = new AbortController().signal
            const result = await (value as DefaultClient).instance.resolve({ signal })
            expect(result.isOk()).toBe(true)
        } else
            expect(
                Exit.isSuccess(await Effect.runPromiseExit((value as NativeClient).instance.resolve(undefined))),
            ).toBe(true)
        expect(fetch).toHaveBeenCalledTimes(1)
    },
)

test.each(modes)("%s keeps throwing resolve-option access inside its public failure boundary", async (mode) => {
    const fetch = vi.fn(async () => Response.json(document()))
    vi.stubGlobal("fetch", fetch)
    const value = await client(mode)
    const options = Object.defineProperty({}, "timeoutMs", {
        get() {
            throw new Error("fixture timeout getter")
        },
    })
    if (mode === "default") {
        const defaultApi = value as DefaultClient
        let pending: ReturnType<typeof defaultApi.instance.resolve> | undefined
        expect(() => {
            pending = defaultApi.instance.resolve(options as never)
        }).not.toThrow()
        await expect(settle(pending!)).rejects.toMatchObject({
            name: "SdkDefect",
            operation: "instance.resolve",
            reasons: [expect.objectContaining({ kind: "Defect" })],
        })
    } else {
        const native = value as NativeClient
        let operation: ReturnType<typeof native.instance.resolve> | undefined
        expect(() => {
            operation = native.instance.resolve(options as never)
        }).not.toThrow()
        const exit = await Effect.runPromiseExit(operation!)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) expect(Cause.hasDies(exit.cause)).toBe(true)
    }
    expect(fetch).not.toHaveBeenCalled()
})

test.each(modes)("%s awaits final deadline discovery cleanup before returning its timeout", async (mode) => {
    vi.useFakeTimers({ now: 0, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] })
    const held = heldDiscovery()
    vi.stubGlobal("fetch", held.fetch)
    const value = await client(mode)
    const pending =
        mode === "default"
            ? (value as DefaultClient).instance.resolve({ timeoutMs: 1_000 })
            : Effect.runPromiseExit((value as NativeClient).instance.resolve({ timeoutMs: 1_000 }))
    await held.requestStarted
    await vi.advanceTimersByTimeAsync(1_000)
    await held.cleanupStarted
    let completed = false
    void Promise.resolve(pending).then(() => {
        completed = true
    })
    await Promise.resolve()
    expect(held.aborts).toBe(1)
    expect(completed).toBe(false)
    held.releaseCleanup()

    if (mode === "default") {
        const result = await (pending as ReturnType<DefaultClient["instance"]["resolve"]>)
        expect(result.isErr() && result.error).toMatchObject({ _tag: "ConnectionTimeoutError", timeoutMs: 1_000 })
    } else {
        const exit = await (pending as Promise<Exit.Exit<{ readonly apiCodeVersion: number }, unknown>>)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
            const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
            expect(failure?._tag === "Fail" && failure.error).toMatchObject({
                _tag: "ConnectionTimeoutError",
                timeoutMs: 1_000,
            })
        }
    }

    vi.stubGlobal("fetch", async () => Response.json(document()))
    expect((await settle(value.instance.resolve())).apiCodeVersion).toBe(7)
})

test.each(modes)("%s leaves coalesced discovery alive when one caller deadline expires", async (mode) => {
    vi.useFakeTimers({ now: 0, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] })
    const held = heldDiscovery()
    vi.stubGlobal("fetch", held.fetch)
    const value = await client(mode)
    const first =
        mode === "default"
            ? (value as DefaultClient).instance.resolve({ timeoutMs: 1_000 })
            : Effect.runPromiseExit((value as NativeClient).instance.resolve({ timeoutMs: 1_000 }))
    await held.requestStarted
    const second =
        mode === "default"
            ? (value as DefaultClient).instance.resolve({ timeoutMs: 5_000 })
            : Effect.runPromiseExit((value as NativeClient).instance.resolve({ timeoutMs: 5_000 }))
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(1_000)

    if (mode === "default") {
        const result = await (first as ReturnType<DefaultClient["instance"]["resolve"]>)
        expect(result.isErr() && result.error).toMatchObject({ _tag: "ConnectionTimeoutError", timeoutMs: 1_000 })
    } else {
        const exit = await (first as Promise<Exit.Exit<{ readonly apiCodeVersion: number }, unknown>>)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
            const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
            expect(failure?._tag === "Fail" && failure.error).toMatchObject({
                _tag: "ConnectionTimeoutError",
                timeoutMs: 1_000,
            })
        }
    }
    expect(held.aborts).toBe(0)
    held.complete()

    if (mode === "default") {
        const result = await (second as ReturnType<DefaultClient["instance"]["resolve"]>)
        expect(result.isOk() && result.value.apiCodeVersion).toBe(7)
    } else {
        const exit = await (second as Promise<Exit.Exit<{ readonly apiCodeVersion: number }, unknown>>)
        expect(Exit.isSuccess(exit) && exit.value.apiCodeVersion).toBe(7)
    }
    expect(held.fetch).toHaveBeenCalledTimes(1)
})

test.each(modes)("%s accepts explicit insecure local discovery only with opt-in", async (mode) => {
    const insecure = { ...document(), endpoints: { ...document().endpoints, api_public: "http://127.0.0.1:8080" } }
    vi.stubGlobal("fetch", async () => Response.json(insecure))
    if (mode === "default") {
        expect(
            expectThrown(() => createClient({ token: "fixture", instance: { url: "http://127.0.0.1:3000" } })),
        ).toMatchObject({ _tag: "ConfigurationError", field: "instance" })
        const allowed = createClient({
            token: "fixture",
            instance: { url: "http://127.0.0.1:3000", allowInsecure: true },
        })
        try {
            expect((await settle(allowed.instance.resolve())).endpoints.apiPublic).toBe("http://127.0.0.1:8080")
        } finally {
            ;(await allowed.shutdown())._unsafeUnwrap()
        }
        return
    }
    const rejectedScope = Scope.makeUnsafe()
    expect(
        await expectDefect(
            createNative({ token: "fixture", instance: { url: "http://127.0.0.1:3000" } }).pipe(
                Scope.provide(rejectedScope),
            ),
        ),
    ).toMatchObject({ _tag: "ConfigurationError", field: "instance" })
    await Effect.runPromise(Scope.close(rejectedScope, Exit.void))
    const scope = Scope.makeUnsafe()
    const allowed = await Effect.runPromise(
        createNative({ token: "fixture", instance: { url: "http://127.0.0.1:3000", allowInsecure: true } }).pipe(
            Scope.provide(scope),
        ),
    )
    try {
        expect((await settle(allowed.instance.resolve())).endpoints.apiPublic).toBe("http://127.0.0.1:8080")
    } finally {
        await Effect.runPromise(allowed.shutdown())
        await Effect.runPromise(Scope.close(scope, Exit.void))
    }
})

test.each(modes)("%s rejects bootstrap downgrade and non-canonical redirect targets", async (mode) => {
    for (const location of ["http://community.example/.well-known/fluxer", "https://community.example/other"]) {
        vi.stubGlobal("fetch", async () => new Response(null, { status: 308, headers: { location } }))
        const value = await client(mode)
        await expect(settle(value.instance.resolve())).rejects.toMatchObject({
            _tag: "ConnectionError",
            reason: "protocol",
        })
        vi.unstubAllGlobals()
    }
})

test.each(modes)(
    "%s keeps shared discovery alive for another waiter and cleans it after the last cancellation",
    async (mode) => {
        let entered!: () => void
        let aborted = 0
        const started = new Promise<void>((resolve) => {
            entered = resolve
        })
        vi.stubGlobal(
            "fetch",
            (_url: string, init: RequestInit) =>
                new Promise<Response>((_resolve, reject) => {
                    const abort = () => {
                        aborted += 1
                        reject(init.signal?.reason)
                    }
                    if (init.signal?.aborted) abort()
                    else init.signal?.addEventListener("abort", abort, { once: true })
                    entered()
                }),
        )
        const value = await client(mode)
        const first = new AbortController()
        const second = new AbortController()
        if (mode === "default") {
            const defaultApi = value as DefaultClient
            const one = defaultApi.instance.resolve({ signal: first.signal })
            await started
            const two = defaultApi.instance.resolve({ signal: second.signal })
            first.abort()
            const firstResult = await one
            expect(firstResult.isErr()).toBe(true)
            if (firstResult.isErr()) expect(firstResult.error._tag).toBe("CancelledError")
            expect(aborted).toBe(0)
            second.abort()
            const secondResult = await two
            expect(secondResult.isErr()).toBe(true)
            if (secondResult.isErr()) expect(secondResult.error._tag).toBe("CancelledError")
        } else {
            const native = value as NativeClient
            const one = Effect.runPromiseExit(native.instance.resolve(), { signal: first.signal })
            await started
            const two = Effect.runPromiseExit(native.instance.resolve(), { signal: second.signal })
            first.abort()
            expect(Exit.isFailure(await one)).toBe(true)
            expect(aborted).toBe(0)
            second.abort()
            expect(Exit.isFailure(await two)).toBe(true)
        }
        await vi.waitFor(() => expect(aborted).toBe(1))
        vi.stubGlobal("fetch", async () => Response.json(document()))
        expect((await settle(value.instance.resolve())).apiCodeVersion).toBe(7)
    },
)

test.each(modes)(
    "%s admits held discovery through the local request limit and removes cancelled waiters",
    async (mode) => {
        let release!: () => void
        const held = new Promise<void>((resolve) => (release = resolve))
        let discoveryCalls = 0
        let messages = 0
        vi.stubGlobal("fetch", async (url: string) => {
            if (url === `${selected}/.well-known/fluxer`) {
                discoveryCalls++
                await held
                return Response.json(document())
            }
            messages++
            return Response.json({ id: "10", channel_id: "20", content: "", author: { id: "30", username: "fixture" } })
        })
        const value = await client(mode)
        const admitted = Array.from({ length: 4 }, () =>
            settle(value.messages.send("20", { content: "held discovery" })),
        )
        try {
            await vi.waitFor(() => expect(discoveryCalls).toBe(1))
            const controller = new AbortController()
            const input = { content: "cancelled discovery waiter" }
            const queued =
                mode === "default"
                    ? settle((value as DefaultClient).messages.send("20", input, { signal: controller.signal }))
                    : Effect.runPromiseExit((value as NativeClient).messages.send("20", input), {
                          signal: controller.signal,
                      })
            await turn()
            controller.abort()
            if (mode === "default") await expect(queued).rejects.toBeInstanceOf(CancelledError)
            else {
                const exit = (await queued) as Exit.Exit<unknown, unknown>
                expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
            }
            expect(messages).toBe(0)
        } finally {
            release()
            await Promise.all(admitted)
        }
        expect(messages).toBe(4)
    },
)

test.each(modes)("%s coalesces shutdown while a final discovery waiter is cleaning up", async (mode) => {
    let entered!: () => void
    let aborted = 0
    const enteredFetch = new Promise<void>((resolve) => {
        entered = resolve
    })
    vi.stubGlobal(
        "fetch",
        (_url: string, init: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
                const abort = () => {
                    aborted += 1
                    reject(init.signal?.reason)
                }
                if (init.signal?.aborted) abort()
                else init.signal?.addEventListener("abort", abort, { once: true })
                entered()
            }),
    )
    const value = await client(mode)
    const pending =
        mode === "default"
            ? (value as DefaultClient).instance.resolve()
            : Effect.runPromiseExit((value as NativeClient).instance.resolve())
    await enteredFetch
    if (mode === "default") {
        const defaultApi = value as DefaultClient
        const shutdowns = await Promise.all([defaultApi.shutdown(), defaultApi.shutdown()])
        for (const shutdown of shutdowns) shutdown._unsafeUnwrap()
        const result = await pending
        expect("isErr" in result && result.isErr() && result.error._tag).toBe("ClientClosedError")
    } else {
        await Effect.runPromise(Effect.all([(value as NativeClient).shutdown(), (value as NativeClient).shutdown()]))
        const exit = await (pending as Promise<Exit.Exit<unknown, unknown>>)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
            const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
            expect(failure?._tag === "Fail" && failure.error).toMatchObject({ _tag: "ClientClosedError" })
        }
    }
    expect(aborted).toBe(1)
})

test.each(modes)("%s gives webhook-only clients the same credential-free instance resolver", async (mode) => {
    const fetch = vi.fn(async () => Response.json(document()))
    vi.stubGlobal("fetch", fetch)
    const scope = Scope.makeUnsafe()
    const value =
        mode === "default"
            ? createWebhookClient({ id: "1", token: "fixture", instance: { url: selected } })
            : await Effect.runPromise(
                  createNativeWebhook({ id: "1", token: "fixture", instance: { url: selected } }).pipe(
                      Scope.provide(scope),
                  ),
              )
    const resolved = await settle(value.instance.resolve())
    expect(resolved.links.message({ id: "3", channelId: "2" }, { id: "2" })).toBe(
        "https://app.community.example/channels/@me/2/3",
    )
    expect(fetch).toHaveBeenCalledTimes(1)
    const closed = value.shutdown()
    if (Effect.isEffect(closed)) await Effect.runPromise(closed)
    else await closed
    await Effect.runPromise(Scope.close(scope, Exit.void))
})

test.each(modes)("%s reads an announced web domain migration and records it once", async (mode) => {
    const records: LogRecord[] = []
    const fetch = vi.fn(async () =>
        Response.json(
            document({
                endpoints: { ...document().endpoints, webapp: "https://web.community.example" },
                domain_migration: {
                    enabled: true,
                    anonymous_rollout_basis_points: 2_500,
                    rollout_salt: "domain-migration-v1",
                    standalone_forwarding: false,
                },
            }),
        ),
    )
    vi.stubGlobal("fetch", fetch)
    const value = await setup(mode, {
        instance: { url: selected },
        logging: { sink: (record: LogRecord) => records.push(record) },
    })
    const resolved = await settle(value.instance.resolve())
    await settle(value.instance.resolve())
    expect(resolved.domainMigration).toEqual({
        enabled: true,
        anonymousRolloutBasisPoints: 2_500,
        standaloneForwarding: false,
    })
    expect(resolved.links.channel({ id: "20", guildId: "10" })).toBe("https://web.community.example/channels/10/20")
    expect(records.filter((record) => record.code === "lifecycle.domainMigration")).toEqual([
        expect.objectContaining({
            level: "info",
            fields: expect.objectContaining({ enabled: true, webapp: "web.community.example" }),
        }),
    ])
})

test.each(modes)(
    "%s exposes a temporary discovery pause independently of discovery and preserves the legacy passkey domain",
    async (mode) => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () =>
                Response.json(
                    document({
                        features: { presigned_attachment_uploads: false, discovery_applications_paused: true },
                        domain_migration: { enabled: true, passkey_legacy_rp_id: "old.example" },
                    }),
                ),
            ),
        )
        const value = await client(mode)
        expect(await settle(value.instance.resolve())).toMatchObject({
            discoveryEnabled: true,
            discoveryApplicationsPaused: true,
            domainMigration: { passkeyLegacyRpId: "old.example" },
        })
    },
)

const discoveryFeatures = [
    ["true", { presigned_attachment_uploads: false, discovery_enabled: true }, true],
    ["false", { presigned_attachment_uploads: false, discovery_enabled: false }, false],
    ["absent", { presigned_attachment_uploads: false }, true],
] as const

for (const [name, features, expected] of discoveryFeatures)
    test.each(modes)(`%s exposes a ${name} discovery_enabled flag as discoveryEnabled ${expected}`, async (mode) => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => Response.json(document({ features }))),
        )
        const value = await client(mode)
        const resolved = await settle(value.instance.resolve())
        expect(resolved.discoveryEnabled).toBe(expected)
        expect(resolved.discoveryApplicationsPaused).toBe(false)
    })

test.each(modes)("%s rejects a discovery document whose discovery_enabled is not a boolean", async (mode) => {
    for (const discoveryEnabled of ["false", 0, null, {}]) {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () =>
                Response.json(
                    document({
                        features: { presigned_attachment_uploads: false, discovery_enabled: discoveryEnabled },
                    }),
                ),
            ),
        )
        const value = await client(mode)
        await expect(settle(value.instance.resolve())).rejects.toMatchObject({
            _tag: "ConnectionError",
            reason: "protocol",
        })
        vi.unstubAllGlobals()
    }
})

test.each(modes)("%s resolves discovery with Fluxer's age policy and desktop transport endpoint", async (mode) => {
    // Fluxer requires age_policy and adds api_transport for its own desktop app only, so bots keep using api_public
    vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
            Response.json(
                document({
                    endpoints: { ...document().endpoints, api_transport: "https://transport.community.example/api" },
                    age_policy: { geos: [{ country_code: "GB", region_code: null, action: "restrict" }] },
                }),
            ),
        ),
    )
    const value = await client(mode)
    const resolved = await settle(value.instance.resolve())
    expect(resolved.endpoints).toEqual({
        apiPublic: "https://api.community.example/root",
        apiTransport: "https://transport.community.example/api",
        gateway: "wss://gateway.community.example/socket",
        media: "https://media.community.example",
        staticCdn: "https://static.community.example",
        webapp: "https://app.community.example",
        invite: "https://join.community.example",
    })
})

test.each([undefined, null, { enabled: "yes" }, []])(
    "a malformed or absent domain migration %j is null",
    async (migration) => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => Response.json(document(migration === undefined ? {} : { domain_migration: migration }))),
        )
        const value = await client("default")
        const resolved = await settle(value.instance.resolve())
        expect(resolved.domainMigration).toBeNull()
    },
)

for (const [name, wire] of [
    ["soundboard", "soundboard"],
    ["fluxerVoice", "fluxer_voice"],
] as const) {
    for (const advertised of [true, false])
        test.each(modes)(`%s exposes an advertised ${wire} feature as ${name} ${advertised}`, async (mode) => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json(document({ features: { presigned_attachment_uploads: false, [wire]: advertised } })),
                ),
            )
            const value = await client(mode)
            expect((await settle(value.instance.resolve()))[name]).toBe(advertised)
        })

    test.each(modes)(`%s omits ${name} when an older server sends no ${wire} feature`, async (mode) => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => Response.json(document())),
        )
        const value = await client(mode)
        expect(await settle(value.instance.resolve())).not.toHaveProperty(name)
    })

    test.each(modes)(`%s resolves the instance without ${name} when ${wire} is not a boolean`, async (mode) => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () =>
                Response.json(document({ features: { presigned_attachment_uploads: false, [wire]: "true" } })),
            ),
        )
        const value = await client(mode)
        expect(await settle(value.instance.resolve())).not.toHaveProperty(name)
    })
}

const proxyAttachmentFeatures = [
    ["true", { presigned_attachment_uploads: false, proxy_attachments_through_api: true }, true],
    ["false", { presigned_attachment_uploads: false, proxy_attachments_through_api: false }, false],
    ["absent", { presigned_attachment_uploads: false }, false],
] as const

for (const [name, features, expected] of proxyAttachmentFeatures)
    test.each(modes)(
        `%s exposes a ${name} proxy_attachments_through_api flag as proxyAttachmentsThroughApi ${expected}`,
        async (mode) => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () => Response.json(document({ features }))),
            )
            const value = await client(mode)
            const resolved = await settle(value.instance.resolve())
            expect(resolved.proxyAttachmentsThroughApi).toBe(expected)
        },
    )

test.each(modes)(
    "%s rejects a discovery document whose proxy_attachments_through_api is not a boolean",
    async (mode) => {
        for (const proxyAttachmentsThroughApi of ["true", 1, null, {}]) {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    Response.json(
                        document({
                            features: {
                                presigned_attachment_uploads: false,
                                proxy_attachments_through_api: proxyAttachmentsThroughApi,
                            },
                        }),
                    ),
                ),
            )
            const value = await client(mode)
            await expect(settle(value.instance.resolve())).rejects.toMatchObject({
                _tag: "ConnectionError",
                reason: "protocol",
            })
            vi.unstubAllGlobals()
        }
    },
)

test.each(modes)(
    "%s keeps a waiter that queued behind stopping discovery interruptible by its deadline",
    async (mode) => {
        vi.useFakeTimers({ now: 0, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] })
        const first = heldDiscovery()
        const second = heldDiscovery()
        let calls = 0
        vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
            calls += 1
            return calls === 1 ? first.fetch(url, init) : second.fetch(url, init)
        })
        const value = await client(mode)
        const firstResolve =
            mode === "default"
                ? (value as DefaultClient).instance.resolve({ timeoutMs: 1_000 })
                : Effect.runPromiseExit((value as NativeClient).instance.resolve({ timeoutMs: 1_000 }))
        await first.requestStarted
        await vi.advanceTimersByTimeAsync(1_000)
        await first.cleanupStarted

        // The second caller arrives while the first discovery is stopping and must stay interruptible on its replacement
        const secondResolve =
            mode === "default"
                ? (value as DefaultClient).instance.resolve({ timeoutMs: 1_000 })
                : Effect.runPromiseExit((value as NativeClient).instance.resolve({ timeoutMs: 1_000 }))
        await Promise.resolve()
        await Promise.resolve()
        first.releaseCleanup()
        await second.requestStarted
        expect(calls).toBe(2)

        await vi.advanceTimersByTimeAsync(1_000)
        await second.cleanupStarted
        expect(second.aborts).toBe(1)
        second.releaseCleanup()

        for (const pending of [firstResolve, secondResolve]) {
            if (mode === "default") {
                const result = await (pending as ReturnType<DefaultClient["instance"]["resolve"]>)
                expect(result.isErr() && result.error).toMatchObject({
                    _tag: "ConnectionTimeoutError",
                    timeoutMs: 1_000,
                })
            } else {
                const exit = await (pending as Promise<Exit.Exit<unknown, unknown>>)
                expect(Exit.isFailure(exit)).toBe(true)
                if (Exit.isFailure(exit)) {
                    const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
                    expect(failure?._tag === "Fail" && failure.error).toMatchObject({
                        _tag: "ConnectionTimeoutError",
                        timeoutMs: 1_000,
                    })
                }
            }
        }
    },
)

test.each(modes)(
    "%s keeps a waiter that queued behind stopping discovery cancellable by caller abort",
    async (mode) => {
        const first = heldDiscovery()
        const second = heldDiscovery()
        let calls = 0
        vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
            calls += 1
            return calls === 1 ? first.fetch(url, init) : second.fetch(url, init)
        })
        const value = await client(mode)
        const firstAbort = new AbortController()
        const secondAbort = new AbortController()
        const firstResolve =
            mode === "default"
                ? (value as DefaultClient).instance.resolve({ signal: firstAbort.signal })
                : Effect.runPromiseExit((value as NativeClient).instance.resolve(), { signal: firstAbort.signal })
        await first.requestStarted
        firstAbort.abort()
        await first.cleanupStarted

        const secondResolve =
            mode === "default"
                ? (value as DefaultClient).instance.resolve({ signal: secondAbort.signal })
                : Effect.runPromiseExit((value as NativeClient).instance.resolve(), { signal: secondAbort.signal })
        await turn()
        first.releaseCleanup()
        await second.requestStarted
        expect(calls).toBe(2)

        secondAbort.abort()
        await second.cleanupStarted
        expect(second.aborts).toBe(1)
        second.releaseCleanup()

        for (const pending of [firstResolve, secondResolve]) {
            if (mode === "default") {
                const result = await (pending as ReturnType<DefaultClient["instance"]["resolve"]>)
                expect(result.isErr() && result.error).toBeInstanceOf(CancelledError)
            } else {
                const exit = await (pending as Promise<Exit.Exit<unknown, unknown>>)
                expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
            }
        }

        vi.stubGlobal("fetch", async () => Response.json(document()))
        expect((await settle(value.instance.resolve())).apiCodeVersion).toBe(7)
    },
)

test.each(modes)(
    "%s parses discovery Retry-After strictly across empty, numeric, HTTP-date and invalid values",
    async (mode) => {
        const now = Date.UTC(2026, 0, 1, 12, 0, 0)
        vi.spyOn(Date, "now").mockReturnValue(now)
        const cases: readonly {
            readonly header: string | null
            readonly body?: unknown
            readonly expected: number | null
        }[] = [
            { header: "", expected: null },
            { header: "   ", expected: null },
            { header: "0", expected: 0 },
            { header: "2", expected: 2_000 },
            { header: "1.5", expected: 1_500 },
            { header: new Date(now + 4_000).toUTCString(), expected: 4_000 },
            { header: new Date(now - 5_000).toUTCString(), expected: 0 },
            { header: "-5", expected: null },
            { header: "not-a-date", expected: null },
            { header: "", body: { retry_after: 3 }, expected: 3_000 },
        ]
        for (const entry of cases) {
            vi.stubGlobal("fetch", async () => {
                const headers = entry.header === null ? undefined : { "retry-after": entry.header }
                return entry.body === undefined
                    ? new Response("rate limited", { status: 429, ...(headers ? { headers } : {}) })
                    : Response.json(entry.body, { status: 429, ...(headers ? { headers } : {}) })
            })
            const value = await client(mode)
            await expect(settle(value.instance.resolve())).rejects.toMatchObject({
                _tag: "RateLimitError",
                retryAfterMs: entry.expected,
            })
            vi.unstubAllGlobals()
        }
    },
)

test.each(modes)("%s preserves custom, default and unadvertised approval notices", async (mode) => {
    const policy = { mode: "approval", admin_registration_urls_enabled: true }
    const expected = { mode: "approval", adminRegistrationUrlsEnabled: true }
    const notice = "A moderator will review this request within 24 hours"
    for (const [extra, projected] of [
        [{ pending_approval_message: notice }, { pendingApprovalMessage: notice }],
        [{ pending_approval_message: null }, { pendingApprovalMessage: null }],
        [{}, {}],
        [{ pending_approval_message: false }, {}],
    ] as const) {
        vi.stubGlobal("fetch", async () => Response.json(document({ registration: { ...policy, ...extra } })))
        const value = await client(mode)
        const { registration } = await settle(value.instance.resolve())
        expect(registration).toStrictEqual({ ...expected, ...projected })
        expect(Object.isFrozen(registration)).toBe(true)
    }
})

test.each(modes)("%s resolves extended InstanceEndpoints and optional discovery metadata sections", async (mode) => {
    vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
            Response.json(
                document({
                    version: "2026.12.0",
                    codename: "aurora",
                    custom_badges_version: "b42",
                    endpoints: {
                        ...document().endpoints,
                        api: "https://api-internal.community.example",
                        api_client: "https://client.community.example",
                        api_transport: "https://transport.community.example",
                        upload_relay: "https://upload.community.example",
                        marketing: "https://community.example",
                        docs: "https://docs.community.example",
                        admin: "https://admin.community.example",
                        gift: "https://gift.community.example",
                    },
                    guild_badges: [
                        {
                            id: "50",
                            name: "Founders",
                            description: "Early supporters",
                            asset_url: "https://static.community.example/badges/founders.webp",
                            href: "https://community.example/founders",
                            position: "1",
                        },
                    ],
                    guild_badges_partial: true,
                    built_in_guild_badge_images: {
                        verified: "https://static.community.example/verified.png",
                        partnered: null,
                        discoverable: null,
                    },
                    hidden_built_in_guild_badges: ["partnered"],
                    voice_origins: ["https://voice.community.example"],
                    notice: {
                        id: "n1",
                        message: "Maintenance tonight",
                        url: "https://status.community.example",
                        starts_at: "2026-12-08T20:00:00.000Z",
                        ends_at: null,
                    },
                    captcha: { provider: "altcha" },
                    gif: { provider: "klipy", display_name: "Klipy", attribution_required: true },
                    sso: {
                        enabled: true,
                        enforced: false,
                        username_from_provider: true,
                        display_name: "Community SSO",
                        button_label: null,
                        redirect_uri: "https://sso.community.example/callback",
                    },
                    age_policy: { geos: [{ country_code: "GB", region_code: null, action: "restrict" }] },
                }),
            ),
        ),
    )
    const value = await client(mode)
    const resolved = await settle(value.instance.resolve())
    expect(resolved.version).toBe("2026.12.0")
    expect(resolved.codename).toBe("aurora")
    expect(resolved.customBadgesVersion).toBe("b42")
    expect(resolved.endpoints).toEqual({
        apiPublic: "https://api.community.example/root",
        gateway: "wss://gateway.community.example/socket",
        media: "https://media.community.example",
        staticCdn: "https://static.community.example",
        webapp: "https://app.community.example",
        invite: "https://join.community.example",
        api: "https://api-internal.community.example",
        apiClient: "https://client.community.example",
        apiTransport: "https://transport.community.example",
        uploadRelay: "https://upload.community.example",
        marketing: "https://community.example",
        docs: "https://docs.community.example",
        admin: "https://admin.community.example",
        gift: "https://gift.community.example",
    })
    expect(resolved.guildBadges).toEqual([
        {
            id: "50",
            name: "Founders",
            description: "Early supporters",
            assetUrl: "https://static.community.example/badges/founders.webp",
            href: "https://community.example/founders",
            position: "1",
        },
    ])
    expect(resolved.guildBadgesPartial).toBe(true)
    expect(resolved.builtInGuildBadgeImages).toEqual({
        verified: "https://static.community.example/verified.png",
        partnered: null,
        discoverable: null,
    })
    expect(resolved.hiddenBuiltInGuildBadges).toEqual(["partnered"])
    expect(resolved.voiceOrigins).toEqual(["https://voice.community.example"])
    expect(resolved.notice).toEqual({
        id: "n1",
        message: "Maintenance tonight",
        url: "https://status.community.example",
        startsAt: "2026-12-08T20:00:00.000Z",
        endsAt: null,
    })
    expect(resolved.captcha).toEqual({ provider: "altcha" })
    expect(resolved.gif).toEqual({ provider: "klipy", displayName: "Klipy", attributionRequired: true })
    expect(resolved.sso).toEqual({
        enabled: true,
        enforced: false,
        usernameFromProvider: true,
        displayName: "Community SSO",
        buttonLabel: null,
        redirectUri: "https://sso.community.example/callback",
    })
    expect(resolved.agePolicy).toEqual({
        geos: [{ countryCode: "GB", regionCode: null, action: "restrict" }],
    })
    expect(Object.isFrozen(resolved.endpoints)).toBe(true)
    expect(Object.isFrozen(resolved.guildBadges)).toBe(true)
    expect(Object.isFrozen(resolved.notice)).toBe(true)
})

test.each([
    ["fluxer", true, "fluxer"],
    ["instatus", true, "instatus"],
    [null, true, null],
    ["another", true, null],
    [undefined, true, "instatus"],
    [undefined, false, null],
] as const)("a status page format of %s with Instatus %s reads as %s", async (wire, instatus, expected) => {
    const none = Object.fromEntries(
        [
            ...["icon", "symbol", "logo", "wordmark", "favicon", "favicon_dark", "status_page"].map((k) => `${k}_url`),
            ...["status_page_incident_history", "premium_info", "sign_in_backdrop"].map((name) => `${name}_url`),
            ...["expressions", "profile", "stream", "upload"].map((name) => `premium_showcase_${name}_url`),
            ...["theme_color", "premium_page_color", "custom_css", "upload_limit_message"],
        ].map((name) => [name, null]),
    )
    const branding = {
        ...none,
        product_name: "Community",
        premium_product_name: "Plus",
        status_page_instatus: instatus,
        ...(wire === undefined ? {} : { status_page_format: wire }),
        trusted_domains: [],
    }
    vi.stubGlobal("fetch", async () =>
        Response.json(
            document({
                app_public: {
                    branding,
                    setup: { configured: true, admin_url: null },
                    legal: { terms_url: null, privacy_url: null, guidelines_url: null },
                    registration: { collect_date_of_birth: false },
                },
            }),
        ),
    )
    const value = await client("default")
    expect((await settle(value.instance.resolve())).appPublic?.branding.statusPageFormat).toBe(expected)
})
