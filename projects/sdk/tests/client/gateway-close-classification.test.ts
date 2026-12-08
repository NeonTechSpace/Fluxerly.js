import { describe, expect, test } from "vitest"
import { AuthenticationError, ConnectionError, RateLimitError } from "../../src/errors.js"
import { maximumTimerMs } from "../../src/internal/clock.js"
import { readDispatchEnvelope, readRateLimited } from "../../src/internal/gateway/frames.js"
import { classifyClose, closeReasonText } from "../../src/internal/gateway/session.js"
import { closeCodeInfo, Opcode, opcodeName } from "../../src/internal/protocol/gateway.js"

describe("pinned provider gateway close lifecycle", () => {
    test("keeps established sessions resumable after timeout and rate-limit closes", () => {
        const timeout = classifyClose(4009, true)
        expect(timeout).toMatchObject({
            retry: true,
            resetSession: false,
            failure: { _tag: "ConnectionError", reason: "closed", status: 4009 },
        })
        expect(timeout.failure).toBeInstanceOf(ConnectionError)

        const limited = classifyClose(4008, true)
        expect(limited).toMatchObject({ retry: true, resetSession: false })
        expect(limited.failure).toBeInstanceOf(RateLimitError)
    })

    test("blames the bot's missing heartbeat for 4009, not a missing server acknowledgement", () => {
        // Fluxer closes with 4009 when no heartbeat from the client arrived in time
        expect(closeCodeInfo(4009).meaning).not.toMatch(/acknowledg/i)
    })

    test("names opcode 28 for logs and leaves an unknown opcode unnamed", () => {
        expect(opcodeName(28)).toBe("REQUEST_FORUM_UNREADS")
        expect(opcodeName(99)).toBeNull()
    })

    test("resets only the rejected resume attempt and retains permanent startup failures", () => {
        expect(classifyClose(4007, true)).toMatchObject({ retry: true, resetSession: true })
        expect(classifyClose(4007, false)).toMatchObject({ retry: true, resetSession: false })

        const authentication = classifyClose(4004, true)
        expect(authentication).toMatchObject({ retry: false, resetSession: false })
        expect(authentication.failure).toBeInstanceOf(AuthenticationError)

        for (const code of [4001, 4002, 4003, 4005, 4010, 4011, 4012])
            expect(classifyClose(code, false)).toMatchObject({
                retry: false,
                resetSession: false,
                failure: { _tag: "ConnectionError", reason: "protocol", status: code },
            })
    })

    test("keeps a close reason for logs only, as one bounded line", () => {
        expect(closeReasonText(new TextEncoder().encode("Too many\r\nconnections"))).toBe("Too many connections")
        expect(closeReasonText("\u202e\u0000 ")).toBeUndefined()
        expect(closeReasonText(undefined)).toBeUndefined()
        expect(closeReasonText(`${"é".repeat(200)}`)).toHaveLength(123)
        // The reason never changes how a close code is handled
        expect(classifyClose(4008, true, "any reason")).toMatchObject({ retry: true, closeReason: "any reason" })
        // A pre-READY RATE_LIMITED notice attaches its retryAfterMs to a 4008 RateLimitError
        const withRetryAfter = classifyClose(4008, false, "Session starts rate limited, retry after 13s", 12_345)
        expect(withRetryAfter).toMatchObject({
            retry: true,
            resetSession: false,
            end: "closed",
            closeCode: 4008,
            closeReason: "Session starts rate limited, retry after 13s",
            failure: { _tag: "RateLimitError", source: "gateway", retryAfterMs: 12_345 },
        })
    })
})

describe("RATE_LIMITED dispatch envelope and payload validation", () => {
    test("accepts sequence-less RATE_LIMITED after HELLO only with valid opcode, retry_after and meta", () => {
        expect(
            readDispatchEnvelope(
                { op: Opcode.dispatch, t: "RATE_LIMITED", d: { opcode: 2, retry_after: 12.345, meta: {} } },
                true,
            ),
        ).toEqual({
            rejected: false,
            sequence: null,
            type: "RATE_LIMITED",
            rateLimit: { rejected: false, opcode: 2, retryAfterMs: 12_345, meta: {} },
        })

        expect(
            readDispatchEnvelope(
                { op: Opcode.dispatch, s: null, t: "RATE_LIMITED", d: { opcode: 2, retry_after: 0, meta: {} } },
                true,
            ),
        ).toEqual({
            rejected: false,
            sequence: null,
            type: "RATE_LIMITED",
            rateLimit: { rejected: false, opcode: 2, retryAfterMs: 0, meta: {} },
        })

        // Fractional waits round up to whole milliseconds and avoid -0
        expect(readRateLimited({ opcode: 2, retry_after: 0.0001, meta: {} })).toEqual({
            rejected: false,
            opcode: 2,
            retryAfterMs: 1,
            meta: {},
        })
        expect(
            Object.is(
                (readRateLimited({ opcode: 2, retry_after: -0, meta: {} }) as { retryAfterMs: number }).retryAfterMs,
                0,
            ),
        ).toBe(true)

        // Sequenced RATE_LIMITED (such as opcode 8 after READY) continues through the normal sequenced envelope path
        expect(
            readDispatchEnvelope(
                {
                    op: Opcode.dispatch,
                    s: 7,
                    t: "RATE_LIMITED",
                    d: { opcode: 8, retry_after: 1.5, meta: { guild_id: "1" } },
                },
                true,
            ),
        ).toEqual({
            rejected: false,
            sequence: 7,
            type: "RATE_LIMITED",
        })
    })

    test("rejects sequence-less RATE_LIMITED before HELLO, with invalid s, or with malformed d fields", () => {
        expect(
            readDispatchEnvelope(
                { op: Opcode.dispatch, t: "RATE_LIMITED", d: { opcode: 2, retry_after: 5, meta: {} } },
                false,
            ),
        ).toMatchObject({ rejected: true, opcode: Opcode.dispatch, field: "op" })

        for (const badSequence of [-1, 1.5, "1", Number.NaN, Number.POSITIVE_INFINITY]) {
            expect(
                readDispatchEnvelope(
                    {
                        op: Opcode.dispatch,
                        s: badSequence,
                        t: "RATE_LIMITED",
                        d: { opcode: 2, retry_after: 5, meta: {} },
                    },
                    true,
                ),
            ).toMatchObject({ rejected: true, opcode: Opcode.dispatch, field: "s" })
        }

        const invalidBodies: readonly [unknown, string][] = [
            [undefined, "d"],
            [null, "d"],
            [[], "d"],
            ["bad", "d"],
            [{ retry_after: 5, meta: {} }, "d.opcode"],
            [{ opcode: "2", retry_after: 5, meta: {} }, "d.opcode"],
            [{ opcode: 2.5, retry_after: 5, meta: {} }, "d.opcode"],
            [{ opcode: -1, retry_after: 5, meta: {} }, "d.opcode"],
            [{ opcode: 2, meta: {} }, "d.retry_after"],
            [{ opcode: 2, retry_after: -0.1, meta: {} }, "d.retry_after"],
            [{ opcode: 2, retry_after: Number.NaN, meta: {} }, "d.retry_after"],
            [{ opcode: 2, retry_after: Number.POSITIVE_INFINITY, meta: {} }, "d.retry_after"],
            [{ opcode: 2, retry_after: maximumTimerMs / 1_000 + 1, meta: {} }, "d.retry_after"],
            [{ opcode: 2, retry_after: "5", meta: {} }, "d.retry_after"],
            [{ opcode: 2, retry_after: 5 }, "d.meta"],
            [{ opcode: 2, retry_after: 5, meta: null }, "d.meta"],
            [{ opcode: 2, retry_after: 5, meta: [] }, "d.meta"],
            [{ opcode: 2, retry_after: 5, meta: "none" }, "d.meta"],
        ]
        for (const [body, field] of invalidBodies) {
            expect(
                readDispatchEnvelope({ op: Opcode.dispatch, t: "RATE_LIMITED", d: body }, true),
                `${field}: ${JSON.stringify(body)}`,
            ).toMatchObject({
                rejected: true,
                opcode: Opcode.dispatch,
                dispatch: "RATE_LIMITED",
                field,
            })
        }
    })

    test("keeps strict integer sequence enforcement for all non-RATE_LIMITED dispatches", () => {
        for (const type of ["MESSAGE_CREATE", "TYPING_START", "READY", "GUILD_CREATE"]) {
            for (const payload of [
                { op: Opcode.dispatch, t: type, d: {} },
                { op: Opcode.dispatch, s: null, t: type, d: {} },
                { op: Opcode.dispatch, s: -1, t: type, d: {} },
            ]) {
                expect(readDispatchEnvelope(payload, true), `${type} ${JSON.stringify(payload)}`).toMatchObject({
                    rejected: true,
                    opcode: Opcode.dispatch,
                    field: "s",
                })
            }
        }
    })
})
