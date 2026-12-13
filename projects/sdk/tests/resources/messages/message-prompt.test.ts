import { setImmediate as turn } from "node:timers/promises"
import { Cause, Effect, Exit, Scope } from "effect"
import { expect, expectTypeOf, onTestFinished, test, vi } from "vitest"
import {
    commands,
    MessageBuilder,
    MessageType,
    SdkDefect,
    type AskResult,
    type Message,
    type MessageFields,
} from "../../../src/index.js"
import { createTestBot, createTestClient, type Fixtures, type TestResponse } from "../../../src/testing.js"
import { createTestBot as nativeBot, createTestClient as nativeClient } from "../../../src/effect-testing.js"
import { clientServices } from "../../../src/internal/client-registry.js"
import type { ClientOwner } from "../../../src/internal/client.js"
import { modes, type Mode } from "../../support/both-apis.js"
import { sdkClock } from "../../support/client-clock.js"
import { expectErr, settle } from "../../support/settle.js"

const channelId = "20"
const userId = "30"
const route = "POST /channels/20/messages"
const parse = (text: string) => commands.parseArgument(text, { type: "integer", min: 1 })

function prompt(fixtures: Fixtures, id = "90") {
    return { body: fixtures.message({ id, channel_id: channelId, author: fixtures.botUser() }) }
}

function reply(fixtures: Fixtures, target = "90", content = "42") {
    return {
        ...fixtures.message({
            channel_id: channelId,
            author: fixtures.user({ id: userId }),
            content,
            type: MessageType.Reply,
        }),
        message_reference: { channel_id: channelId, message_id: target, type: 0 },
    }
}

async function setup(mode: Mode, messageFields?: MessageFields) {
    const scope = Scope.makeUnsafe()
    const options = { messageFields, gateway: { ignoredEvents: [] as const } }
    const api =
        mode === "default"
            ? createTestClient(options)
            : await Effect.runPromise(nativeClient(options).pipe(Scope.provide(scope)))
    onTestFinished(async () => {
        await settle(api.shutdown())
        await Effect.runPromise(Scope.close(scope, Exit.void))
    })
    const owner = clientServices(api.client) as ClientOwner
    return { api, listening: () => owner.events.hasMessageCollectors() }
}

const cases = modes.flatMap((mode) =>
    [undefined, [] as const, ["messageReference"] as const].map((messageFields) => ({ mode, messageFields })),
)

test.each(cases)(
    "$mode ask matches just one concurrent question with messageFields $messageFields",
    async ({ mode, messageFields }) => {
        const { api, listening } = await setup(mode, messageFields)
        await settle(api.ready())
        const { fixtures, client } = api
        const sends = api.rest.respond(route, (request) =>
            prompt(fixtures, (request.body as { content: string }).content === "First?" ? "90" : "91"),
        )
        expectTypeOf({ userId }).not.toExtend<Parameters<typeof client.messages.ask<number>>[2]>()
        const question = client.messages.ask(channelId, new MessageBuilder().content("First?"), { userId })
        if (mode === "native") {
            expect(listening()).toBe(false)
            expect(api.requests()).toHaveLength(0)
        }
        const first = settle(question)
        await settle(sends.next())
        const convert = vi.fn(parse)
        const second = settle(client.messages.ask(channelId, { content: "Second?" }, { userId, parse: convert }))
        await settle(sends.next())
        const candidate = reply(fixtures, "91", "17")
        for (const other of [
            { ...candidate, author: fixtures.user({ id: "31" }) },
            { ...candidate, author: fixtures.user({ id: userId, bot: true }) },
            { ...candidate, type: MessageType.Default },
            { ...candidate, channel_id: "21" },
            { ...candidate, message_reference: { ...candidate.message_reference, channel_id: "21" } },
            { ...candidate, message_reference: { ...candidate.message_reference, type: 1 } },
            { ...candidate, message_reference: undefined },
            reply(fixtures, "99"),
        ])
            await settle(api.emit("MESSAGE_CREATE", { ...other, content: "999" }))

        await settle(api.emit("MESSAGE_CREATE", candidate))
        const answer = await second
        expect(answer).toMatchObject({
            reason: "answered",
            message: { id: "91" },
            reply: { id: candidate.id },
            value: 17,
        })
        expect(Object.isFrozen(answer)).toBe(true)
        if (answer.reason !== "answered") expect.fail()
        expectTypeOf(answer.value).toEqualTypeOf<number>()
        expect(Object.hasOwn(answer.reply, "messageReference")).toBe(messageFields?.length !== 0)
        expect(Object.hasOwn(answer.message, "attachments")).toBe(messageFields === undefined)
        expect(convert).toHaveBeenCalledExactlyOnceWith("17")
        expect(listening()).toBe(true)

        await settle(api.emit("MESSAGE_CREATE", reply(fixtures, "90", "  Ada  ")))
        const original = await first
        expect(original).toMatchObject({ reason: "answered", message: { id: "90" }, value: "  Ada  " })
        if (original.reason === "answered") expectTypeOf(original.value).toEqualTypeOf<string>()
        expect(listening()).toBe(false)
        expect(api.requests()).toHaveLength(2)
    },
)

test.each(modes)(
    "%s ask remembers the earliest matching direct reply while the HTTP response is pending",
    async (mode) => {
        const { api, listening } = await setup(mode, [])
        await settle(api.ready())
        const response = Promise.withResolvers<TestResponse>()
        const sends = api.rest.respond(route, () => response.promise)
        const convert = vi.fn(parse)
        const answer = settle(api.client.messages.ask(channelId, "How many?", { userId, parse: convert }))
        await settle(sends.next())
        await settle(api.emit("MESSAGE_CREATE", reply(api.fixtures, "88")))
        await settle(api.emit("MESSAGE_CREATE", reply(api.fixtures, "90", "zero")))
        await settle(api.emit("MESSAGE_CREATE", reply(api.fixtures, "90", "1")))
        await turn()
        expect(convert).not.toHaveBeenCalled()
        response.resolve(prompt(api.fixtures))
        expect(await answer).toMatchObject({ reason: "invalid", reply: { content: "zero" }, message: { id: "90" } })
        expect(convert).toHaveBeenCalledExactlyOnceWith("zero")
        expect(listening()).toBe(false)
    },
)

test.each(modes)(
    "%s ask checks options and readiness before sending, then releases the listener on send failure",
    async (mode) => {
        const { api, listening } = await setup(mode)
        for (const options of [
            {},
            { userId: "0" },
            { userId, parse: 123 },
            { userId, timeoutMs: 0 },
            { userId, idleMs: 20 },
        ])
            expect(await expectErr(api.client.messages.ask(channelId, "Question?", options as never))).toMatchObject({
                _tag: "ConfigurationError",
            })
        expect(await expectErr(api.client.messages.ask(channelId, "Question?", { userId }))).toMatchObject({
            reason: "notConnected",
        })
        expect(api.requests()).toHaveLength(0)
        await settle(api.ready())
        api.rest.respond(route, { status: 403, body: { code: "MISSING_PERMISSIONS", message: "Forbidden" } })
        expect(await expectErr(api.client.messages.ask(channelId, "Question?", { userId }))).toMatchObject({
            _tag: "MessageError",
            status: 403,
        })
        expect(listening()).toBe(false)
    },
)

test.each(modes)("%s ask refuses to send once a draining client stops accepting events", async (mode) => {
    const { api, listening } = await setup(mode)
    await settle(api.ready())
    const held = api.rest.hold("POST /channels/21/messages")
    const active = settle(api.client.messages.send("21", "Still running"))
    await settle(held.request)
    const stopping = settle(api.client.shutdown({ drainMs: 10_000 }))
    try {
        await vi.waitFor(() => expect(api.client.diagnostics().events.accepting).toBe(false))
        expect(api.client.state).toBe("Connected")
        api.rest.respond(route, { status: 403, body: { code: "MISSING_PERMISSIONS", message: "Forbidden" } })
        expect(await expectErr(api.client.messages.ask(channelId, "Question?", { userId }))).toMatchObject({
            _tag: "ClientClosedError",
        })
        expect(api.requests()).toHaveLength(1)
        expect(listening()).toBe(false)
    } finally {
        held.release({ body: api.fixtures.message({ channel_id: "21" }) })
        await Promise.all([active, stopping])
    }
})

test.each(modes)("%s ask times out during and after a send and releases its listener", async (mode) => {
    const clock = sdkClock()
    const { api, listening } = await setup(mode)
    await settle(api.ready())
    for (const pending of [true, false]) {
        const sends = api.rest.respond(
            route,
            pending ? () => new Promise<TestResponse>(() => undefined) : prompt(api.fixtures),
        )
        const answer = settle(api.client.messages.ask(channelId, "Wait?", { userId, timeoutMs: 100 }))
        await settle(sends.next())
        await clock.advance(0)
        expect(listening()).toBe(true)
        await clock.advance(100)
        expect(await answer).toMatchObject({ reason: "timeout", message: pending ? null : { id: "90" } })
        expect(listening()).toBe(false)
    }
})

const cleanupCases = modes.flatMap((mode) =>
    (["timeout", "abort", "disconnect", "short stream"] as const).map((finish) => ({ mode, finish })),
)

test.each(cleanupCases)("$mode ask retains reader cleanup failure on $finish", async ({ mode, finish }) => {
    const clock = sdkClock()
    const { api, listening } = await setup(mode)
    await settle(api.ready())
    const reading = Promise.withResolvers<void>()
    const end = Promise.withResolvers<{ done: true }>()
    const fault = new Error("reader release failed")
    const releaseLock = vi.fn(() => {
        throw fault
    })
    const stream = {
        getReader: () => ({
            read: () => {
                reading.resolve()
                return end.promise
            },
            cancel: async () => end.resolve({ done: true }),
            releaseLock,
        }),
    }
    const controller = new AbortController()
    const options = { userId, timeoutMs: 100, ...(mode === "default" ? { signal: controller.signal } : {}) }
    const input = { attachments: [{ stream, size: 1, filename: "question.txt" }] }
    const question = api.client.messages.ask(channelId, input, options)
    const outcome = Effect.isEffect(question)
        ? Effect.runPromiseExit(question, { signal: controller.signal })
        : Promise.resolve(question).catch((error: unknown) => error)
    await reading.promise
    if (finish === "timeout") await clock.advance(100)
    else if (finish === "abort") controller.abort()
    else if (finish === "disconnect") await settle(api.disconnect())
    else end.resolve({ done: true })

    const result = await outcome
    const defects: unknown[] = []
    if (Exit.isExit(result)) {
        if (Exit.isSuccess(result)) expect.fail("Expected the reader cleanup defect")
        if (finish === "abort") expect(Cause.hasInterrupts(result.cause)).toBe(true)
        for (const reason of result.cause.reasons) if (reason._tag === "Die") defects.push(reason.defect)
    } else {
        if (!(result instanceof SdkDefect)) expect.fail("Expected the reader cleanup defect")
        expect(result.operation).toBe("ask")
        if (finish === "abort") expect(result.reasons).toContainEqual({ kind: "Interruption" })
        for (const reason of result.reasons) if (reason.kind === "Defect") defects.push(reason.defect)
    }
    expect(defects.at(-1)).toBe(fault)
    if (finish === "disconnect")
        expect(defects).toMatchObject([{ _tag: "CollectorError", reason: "connectionLost" }, fault])
    else if (finish === "short stream")
        expect(defects).toMatchObject([{ _tag: "MessageError", reason: "network" }, fault])
    else expect(defects).toHaveLength(1)
    expect(releaseLock).toHaveBeenCalledTimes(1)
    expect(listening()).toBe(false)
})

test.each(modes)("%s ask stops waiting when cancelled and a late reply cannot run the parser", async (mode) => {
    const { api, listening } = await setup(mode)
    await settle(api.ready())
    const sends = api.rest.respond(route, prompt(api.fixtures))
    const convert = vi.fn(parse)
    const controller = new AbortController()
    const options = { userId, parse: convert, ...(mode === "default" ? { signal: controller.signal } : {}) }
    const pending = api.client.messages.ask(channelId, "Wait?", options)
    const outcome = Effect.isEffect(pending)
        ? Effect.runPromiseExit(pending, { signal: controller.signal })
        : Promise.resolve(pending)
    await settle(sends.next())
    await turn()
    controller.abort()
    const exit = await outcome
    if (Exit.isExit(exit)) expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    else expect(exit).toMatchObject({ error: { _tag: "CancelledError", details: { operation: "ask" } } })
    expect(listening()).toBe(false)
    await settle(api.emit("MESSAGE_CREATE", reply(api.fixtures)))
    await turn()
    expect(convert).not.toHaveBeenCalled()
})

test.each(modes)("%s ask stops on disconnect and shutdown while waiting for the prompt ID", async (mode) => {
    for (const finish of ["disconnect", "shutdown"] as const) {
        const { api, listening } = await setup(mode)
        await settle(api.ready())
        const sends = api.rest.respond(route, () => new Promise<TestResponse>(() => undefined))
        const failure = expectErr(api.client.messages.ask(channelId, "Wait?", { userId }))
        await settle(sends.next())
        await settle(api[finish]())
        expect(await failure).toMatchObject(
            finish === "disconnect"
                ? { _tag: "CollectorError", reason: "connectionLost" }
                : { _tag: "ClientClosedError" },
        )
        expect(listening()).toBe(false)
    }
})

test.each(modes)("%s command ask binds the channel and author and infers the parsed value", async (mode) => {
    const scope = Scope.makeUnsafe()
    const answer = Promise.withResolvers<AskResult<Message, number>>()
    const api =
        mode === "default"
            ? createTestBot({
                  commands: {
                      prefix: "!",
                      commands: {
                          count: {
                              execute: async ({ ask }) => answer.resolve(await settle(ask("How many?", { parse }))),
                          },
                      },
                  },
              })
            : await Effect.runPromise(
                  nativeBot({
                      commands: {
                          prefix: "!",
                          commands: {
                              count: {
                                  execute: ({ ask }) => ask("How many?", { parse }).pipe(Effect.map(answer.resolve)),
                              },
                          },
                      },
                  }).pipe(Scope.provide(scope)),
              )
    onTestFinished(async () => {
        if (mode === "default") await settle(api.shutdown())
        await Effect.runPromise(Scope.close(scope, Exit.void))
    })
    await settle(api.ready())
    const sends = api.rest.respond(route, prompt(api.fixtures))
    await settle(
        api.emit(
            "MESSAGE_CREATE",
            api.fixtures.message({
                channel_id: channelId,
                author: api.fixtures.user({ id: userId }),
                content: "!count",
            }),
        ),
    )
    await settle(sends.next())
    await settle(
        api.emit("MESSAGE_CREATE", { ...reply(api.fixtures), author: api.fixtures.user({ id: "31" }), content: "8" }),
    )
    await settle(api.emit("MESSAGE_CREATE", reply(api.fixtures)))
    expect(await answer.promise).toMatchObject({ reason: "answered", value: 42 })
})

test.each(modes)("%s a repeated send nonce cannot let two questions take the same reply", async (mode) => {
    const { api, listening } = await setup(mode)
    await settle(api.ready())
    const sends = api.rest.respond(route, prompt(api.fixtures))
    const input = { content: "Which?", nonce: "same" }
    const first = settle(api.client.messages.ask(channelId, input, { userId }))
    await settle(sends.next())
    const second = settle(api.client.messages.ask(channelId, input, { userId }))
    await settle(sends.next())
    await turn()
    await settle(api.emit("MESSAGE_CREATE", reply(api.fixtures, "90", "red")))
    await Promise.race([first, second])
    await turn()
    expect(listening()).toBe(true)
    await settle(api.emit("MESSAGE_CREATE", reply(api.fixtures, "90", "blue")))
    const results = await Promise.all([first, second])
    expect(results.map((result) => result.reason === "answered" && result.value).sort()).toEqual(["blue", "red"])
    expect(listening()).toBe(false)
})

test.each(modes)(
    "%s questions sharing a nonce claim distinct replies that arrive before both send responses",
    async (mode) => {
        const clock = sdkClock()
        const { api, listening } = await setup(mode, [])
        await settle(api.ready())
        const input = { content: "Which?", nonce: "same" }
        const ask = () => settle(api.client.messages.ask(channelId, input, { userId, timeoutMs: 100 }))
        const firstSend = api.rest.hold(route)
        const first = ask()
        await settle(firstSend.request)
        const secondSend = api.rest.hold(route)
        const second = ask()
        await settle(secondSend.request)
        await settle(api.emit("MESSAGE_CREATE", reply(api.fixtures, "90", "red")))
        await settle(api.emit("MESSAGE_CREATE", reply(api.fixtures, "90", "blue")))
        await turn()
        secondSend.release(prompt(api.fixtures))
        expect(await second).toMatchObject({ reason: "answered", value: "red" })
        expect(listening()).toBe(true)
        firstSend.release(prompt(api.fixtures))
        await clock.advance(0)
        await clock.advance(100)
        expect(await first).toMatchObject({ reason: "answered", value: "blue" })
        expect(listening()).toBe(false)
    },
)

test.each(modes)(
    "%s rejects asynchronous parsing and preserves defects raised by a synchronous parser",
    async (mode) => {
        const { api, listening } = await setup(mode)
        await settle(api.ready())
        const sends = api.rest.respond(route, prompt(api.fixtures))
        const invalid = expectErr(
            api.client.messages.ask(channelId, "Question?", { userId, parse: async () => "unexpected" }),
        )
        await settle(sends.next())
        await settle(api.emit("MESSAGE_CREATE", reply(api.fixtures)))
        expect(await invalid).toMatchObject({ _tag: "ConfigurationError", field: "parse" })
        expect(listening()).toBe(false)
        const fault = new Error("failed conversion")
        const question = api.client.messages.ask(channelId, "Question?", {
            userId,
            parse: () => {
                throw fault
            },
        })
        const checked = Effect.isEffect(question)
            ? Effect.runPromiseExit(question).then((exit) => {
                  expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(fault)
              })
            : expect(Promise.resolve(question)).rejects.toMatchObject({
                  _tag: "SdkDefect",
                  code: "application.defect",
                  cause: fault,
              })
        await settle(sends.next())
        await settle(api.emit("MESSAGE_CREATE", reply(api.fixtures)))
        await checked
        expect(listening()).toBe(false)
    },
)

test.each(modes)("%s an overflowing early reply buffer cancels the stalled send", async (mode) => {
    const { api, listening } = await setup(mode)
    await settle(api.ready())
    const sends = api.rest.respond(route, () => new Promise<TestResponse>(() => undefined))
    const failure = expectErr(api.client.messages.ask(channelId, "Wait?", { userId }))
    await settle(sends.next())
    for (let index = 0; index < 256; index++) {
        await settle(api.emit("MESSAGE_CREATE", reply(api.fixtures, String(index + 1))))
        // Drain the ordinary collector queue separately to exercise the pre-response limit
        if (index % 32 === 0) await turn()
    }
    await turn()
    expect(listening()).toBe(true)
    // A second reply to an existing target also counts against the shared limit
    await settle(api.emit("MESSAGE_CREATE", reply(api.fixtures, "1")))
    expect(await failure).toMatchObject({
        _tag: "CollectorError",
        reason: "overflow",
        limit: "maxPendingMessages",
        capacity: 256,
    })
    expect(listening()).toBe(false)
})
