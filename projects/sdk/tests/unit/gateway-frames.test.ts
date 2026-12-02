import { describe, expect, test } from "vitest"
import { decodeJsonBuffer, readDispatchEnvelope, readHello, readReady } from "../../src/internal/gateway/frames.js"
import { Opcode } from "../../src/internal/protocol/gateway.js"

describe("readHello", () => {
    test("reports op on duplicate HELLO and d.heartbeat_interval on invalid interval", () => {
        expect(readHello({ heartbeat_interval: 45_000 }, false)).toBe(45_000)
        expect(readHello({ heartbeat_interval: 45_000 }, true)).toMatchObject({
            rejected: true,
            opcode: Opcode.hello,
            field: "op",
        })
        expect(readHello({ heartbeat_interval: 0 }, false)).toMatchObject({
            rejected: true,
            opcode: Opcode.hello,
            field: "d.heartbeat_interval",
        })
    })
})

describe("readDispatchEnvelope", () => {
    test("reports op before HELLO, s for invalid sequence values and t for missing or non-string event types", () => {
        expect(readDispatchEnvelope({ op: Opcode.dispatch, s: 0, t: "READY" }, true)).toEqual({
            rejected: false,
            sequence: 0,
            type: "READY",
        })

        expect(readDispatchEnvelope({ op: Opcode.dispatch, s: 1, t: "READY" }, false)).toMatchObject({
            rejected: true,
            opcode: Opcode.dispatch,
            field: "op",
        })

        for (const payload of [
            { op: Opcode.dispatch, t: "READY" },
            { op: Opcode.dispatch, s: "1", t: "READY" },
            { op: Opcode.dispatch, s: null, t: "READY" },
            { op: Opcode.dispatch, s: -1, t: "READY" },
            { op: Opcode.dispatch, s: 1.5, t: "READY" },
            { op: Opcode.dispatch, s: Number.NaN, t: "READY" },
            { op: Opcode.dispatch, s: Number.POSITIVE_INFINITY, t: "READY" },
            { op: Opcode.dispatch, s: Number.NEGATIVE_INFINITY, t: "READY" },
            { op: Opcode.dispatch, s: Number.MAX_SAFE_INTEGER + 1, t: "READY" },
        ]) {
            expect(readDispatchEnvelope(payload, true), JSON.stringify(payload)).toMatchObject({
                rejected: true,
                opcode: Opcode.dispatch,
                field: "s",
            })
        }

        for (const payload of [
            { op: Opcode.dispatch, s: 1 },
            { op: Opcode.dispatch, s: 1, t: null },
            { op: Opcode.dispatch, s: 1, t: 42 },
        ]) {
            expect(readDispatchEnvelope(payload, true), JSON.stringify(payload)).toMatchObject({
                rejected: true,
                opcode: Opcode.dispatch,
                field: "t",
            })
        }
    })
})

describe("readReady", () => {
    test("reports t for duplicate READY and READY while resuming, regardless of body fields", () => {
        for (const body of [{ session_id: "sess-1" }, { session_id: "sess-1", shard: [0, 2] }, {}]) {
            expect(readReady(body, { receivedReady: true, resuming: false, shard: undefined })).toMatchObject({
                rejected: true,
                opcode: Opcode.dispatch,
                dispatch: "READY",
                field: "t",
            })
            expect(readReady(body, { receivedReady: false, resuming: true, shard: [0, 2] })).toMatchObject({
                rejected: true,
                opcode: Opcode.dispatch,
                dispatch: "READY",
                field: "t",
            })
        }
    })

    test("reports d.session_id and d.shard for malformed fresh READY payloads", () => {
        expect(readReady({ session_id: "sess-1" }, { receivedReady: false, resuming: false, shard: undefined })).toBe(
            "sess-1",
        )
        expect(
            readReady(
                { session_id: "sess-1", shard: [0, 2] },
                { receivedReady: false, resuming: false, shard: [0, 2] },
            ),
        ).toBe("sess-1")

        for (const body of [null, {}, { session_id: "" }, { session_id: 123 }]) {
            expect(readReady(body, { receivedReady: false, resuming: false, shard: undefined })).toMatchObject({
                rejected: true,
                opcode: Opcode.dispatch,
                dispatch: "READY",
                field: "d.session_id",
            })
        }

        for (const body of [
            { session_id: "sess-1" },
            { session_id: "sess-1", shard: [1, 2] },
            { session_id: "sess-1", shard: [0] },
            { session_id: "sess-1", shard: "0/2" },
        ]) {
            expect(readReady(body, { receivedReady: false, resuming: false, shard: [0, 2] })).toMatchObject({
                rejected: true,
                opcode: Opcode.dispatch,
                dispatch: "READY",
                field: "d.shard",
            })
        }
    })
})

describe("decodeJsonBuffer", () => {
    test("rejects malformed UTF-8 byte sequences instead of silently substituting replacement characters", () => {
        expect(decodeJsonBuffer(Buffer.from('{"op":11}', "utf8"))).toMatchObject({
            rejected: false,
            op: 11,
            payload: { op: 11 },
        })
        // Invalid lone byte 0xff inside a JSON string would become U+FFFD under non-fatal UTF-8 decoding
        const invalidUtf8 = Buffer.concat([
            Buffer.from('{"op":0,"t":"', "utf8"),
            Buffer.from([0xff, 0xfe]),
            Buffer.from('"}', "utf8"),
        ])
        expect(decodeJsonBuffer(invalidUtf8)).toMatchObject({ rejected: true })
    })
})
