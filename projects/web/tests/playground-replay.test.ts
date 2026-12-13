import assert from "node:assert/strict"
import { test } from "node:test"
import { deflateRawSync } from "node:zlib"
import { createTestWorld } from "../../sdk/dist/testing.js"
import { appendTurn, emptyRecording, recordTurn, repliesMatch } from "../src/lib/playground-replay.ts"
import {
    decodeShareState,
    encodeShareState,
    maxScenarioSteps,
    parseSharePayload,
    type PlaygroundScenarioStep,
} from "../src/lib/playground-share.ts"

const input = { persona: "moderator", content: "!ping", faultWas: null } as const
const embed = { title: "Status", description: "✔" }
const reply = {
    id: "local",
    requestId: 72,
    channelId: createTestWorld().channel.id,
    author: "bot",
    content: "Pong",
    embeds: [{ ...embed, fields: [], color: 32, footerText: "private" }],
}
const result = {
    type: "sayResult",
    requestId: 33,
    ok: true,
    durationMs: 21,
    armedFault: null,
    replies: [reply],
    telemetry: {
        counters: { rateLimitWaits: 0, resumes: 1 },
        requests: [{ method: "POST", path: "/private", index: 1, matched: true, faultInjected: false }],
        logs: [{ time: 0, category: "local", code: "info", level: "info", message: "private" }],
        gateway: [],
    },
} as const
const step: PlaygroundScenarioStep = { persona: "moderator", content: "!ping", replies: [{ content: "Pong", embeds: [embed] }] }
const codeOnly = { code: "export default {}", preset: "commands", mode: "default", sdkChannel: "nightly" } as const

test("conversation sharing keeps only actions, reply text and selected embed fields in order", async () => {
    const turn = recordTurn(input, result)
    assert.deepEqual(turn, step)
    const silent = recordTurn({ ...input, persona: "member", content: "nothing" }, { ...result, replies: [] })
    const recording = appendTurn(appendTurn(emptyRecording, turn), silent)
    const token = await encodeShareState({ ...codeOnly, scenario: recording.steps })
    assert.ok(token)
    assert.deepEqual(await decodeShareState(token), {
        ...codeOnly,
        scenario: [step, { persona: "member", content: "nothing", replies: [] }],
    })
    const withTelemetry = { ...codeOnly, telemetry: result.telemetry }
    const plain = await encodeShareState(withTelemetry)
    assert.ok(plain)
    assert.deepEqual(await decodeShareState(plain), codeOnly)
})

test("unsupported actions and channels block the whole recording, including later messages", () => {
    const first = appendTurn(emptyRecording, step)
    const poll = {
        ...reply,
        poll: {
            question: { text: "Pick" },
            answers: [{ answer_id: 1, poll_media: { text: "One" } }, { answer_id: 2, poll_media: { text: "Two" } }],
            expiry: "2026-01-02T00:00:00Z",
            allow_multiselect: false,
            anonymous_voting: false,
            moderators_see_votes: true,
            results_visibility: 0,
            layout_type: 1,
            dm: false,
            votes: {},
        },
    } as const
    for (const turn of [
        recordTurn({ ...input, persona: "dm" }, { ...result, replies: [] }),
        recordTurn({ ...input, faultWas: "429" }, result),
        recordTurn(input, result, true),
        recordTurn(input, { ...result, ok: false }),
        recordTurn(input, { ...result, handlerFailed: true }),
        recordTurn(input, { ...result, replies: [{ ...reply, channelId: "other" }] }),
        recordTurn(input, { ...result, replies: [poll] }),
        recordTurn(input, { ...result, edits: [{ id: "local", content: "edit" }] }),
        recordTurn(input, { ...result, deletedIds: ["local"] }),
        recordTurn(input, { ...result, reactions: { local: [{ emoji: "!", count: 1, byBot: true, byUser: false }] } }),
    ]) {
        const recording = appendTurn(appendTurn(first, turn), step)
        assert.ok(recording.blocked)
        assert.deepEqual(recording.steps, [])
    }
})

test("untrusted links reject invalid personas, unsupported details, malformed nested data and excessive counts", async () => {
    for (const scenario of [
        null, [], "bad", [null], [{ ...step, persona: "dm" }], [{ ...step, persona: "custom" }],
        [{ ...step, content: " " }], [{ ...step, action: "react" }], [{ ...step, channelId: "other" }],
        [{ ...step, replies: [{}] }], [{ ...step, replies: [{ content: "a", embeds: [null] }] }],
        [{ ...step, replies: [{ content: "", embeds: [{ description: 4 }] }] }],
        [{ ...step, replies: [{ content: "", embeds: [{ title: "Fine", secret: "hidden" }] }] }],
        [{ ...step, replies: Array(17).fill({ content: "" }) }],
        [{ ...step, replies: [{ content: "", embeds: Array(11).fill(embed) }] }],
        Array(maxScenarioSteps + 1).fill(step),
    ]) {
        assert.equal(parseSharePayload({ ...codeOnly, scenario }), null)
    }
    const tooMany = Array<PlaygroundScenarioStep>(maxScenarioSteps).fill(step)
    assert.ok(appendTurn({ steps: tooMany }, step).blocked)
    assert.equal(await encodeShareState({ ...codeOnly, scenario: [...tooMany, step] }), null)
    const large = { ...step, content: "📦".repeat(17_000) }
    const payload = { ...codeOnly, scenario: [large] }
    assert.ok(appendTurn(emptyRecording, large).blocked)
    assert.equal(await encodeShareState(payload), null)
    const compressed = deflateRawSync(JSON.stringify(payload)).toString("base64url")
    assert.equal(await decodeShareState(`z.${compressed}`), null)
})

test("likely credentials block sharing and never become replay expectations", async () => {
    for (const secret of [
        'const token = "sensitive"',
        "Bearer secret-value",
        "password=abc",
        "https://user:password@example.test/",
        "eyJhbGciOiJIUzI1NiJ9.encoded.signature",
        "https://example.test/api/webhooks/123456/secret",
        `123456789012345678.${"a".repeat(48)}`,
    ]) {
        assert.equal(await encodeShareState({ ...codeOnly, code: secret }), null)
        assert.equal(typeof recordTurn({ ...input, content: secret }, result), "string")
        assert.equal(typeof recordTurn(input, { ...result, replies: [{ ...reply, content: secret }] }), "string")
        const unsafe = { ...step, replies: [{ content: "", embeds: [{ title: secret }] }] }
        assert.equal(parseSharePayload({ ...codeOnly, scenario: [unsafe] }), null)
        assert.equal(await encodeShareState({ ...codeOnly, scenario: [unsafe] }), null)
    }
    assert.ok(await encodeShareState({ ...codeOnly, code: "runBot({ token: process.env.FLUXER_BOT_TOKEN })" }))
})

test("replay compares reply count, order, exact text, embed presence, title and description", () => {
    const replies = [...step.replies, { content: "" }]
    assert.ok(repliesMatch([], []))
    assert.ok(repliesMatch(replies, [step.replies[0]!, { content: "", embeds: [] }]))
    for (const changed of [
        [], [...replies].reverse(), step.replies,
        [{ content: "Pong!", embeds: [embed] }, replies[1]!],
        [{ content: "Pong", embeds: [] }, replies[1]!],
        [{ content: "Pong", embeds: [{ ...embed, title: "" }] }, replies[1]!],
        [{ content: "Pong", embeds: [{ ...embed, description: "✖" }] }, replies[1]!],
    ]) assert.equal(repliesMatch(replies, changed), false)
})
