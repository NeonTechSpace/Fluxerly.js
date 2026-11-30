import { expect, test } from "vitest"
import { InputValidationFailure } from "../../src/input-validation.js"
import { maximumTimerMs } from "../../src/internal/clock.js"
import {
    isAbortSignalLike,
    isValidTimeoutMs,
    validateAuditReason,
    validateRequestOptions,
} from "../../src/internal/request-options.js"

test("isValidTimeoutMs accepts integers from 1 through maximumTimerMs and rejects everything else", () => {
    expect(isValidTimeoutMs(1)).toBe(true)
    expect(isValidTimeoutMs(30_000)).toBe(true)
    expect(isValidTimeoutMs(maximumTimerMs)).toBe(true)

    for (const invalid of [
        0,
        -1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        maximumTimerMs + 1,
        "1000",
        null,
        undefined,
    ]) {
        expect(isValidTimeoutMs(invalid)).toBe(false)
    }
})

test("isAbortSignalLike accepts real and structural AbortSignals and rejects malformed values", () => {
    const controller = new AbortController()
    expect(isAbortSignalLike(controller.signal)).toBe(true)
    expect(
        isAbortSignalLike({
            aborted: false,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
        }),
    ).toBe(true)

    for (const invalid of [
        null,
        undefined,
        [],
        "signal",
        {},
        { aborted: "no", addEventListener: () => undefined, removeEventListener: () => undefined },
        { aborted: false, addEventListener: () => undefined },
        { aborted: false, removeEventListener: () => undefined },
    ]) {
        expect(isAbortSignalLike(invalid)).toBe(false)
    }
})

test("validateAuditReason trims valid reasons, rejects controls or oversized text and respects custom paths", () => {
    expect(validateAuditReason(undefined)).toBeUndefined()
    expect(validateAuditReason("  cleaned spam  ")).toBe("cleaned spam")

    const control = validateAuditReason("bad\nreason", "auditReason")
    expect(control).toBeInstanceOf(InputValidationFailure)
    expect((control as InputValidationFailure).detail).toMatchObject({
        path: "auditReason",
        constraint: "format",
    })

    const tooLong = validateAuditReason("a".repeat(513))
    expect(tooLong).toBeInstanceOf(InputValidationFailure)
    expect((tooLong as InputValidationFailure).detail).toMatchObject({
        path: "options.auditReason",
        constraint: "length",
    })
})

test("validateRequestOptions validates object shape, keys, timeoutMs, signal and auditReason with custom error metadata", () => {
    expect(validateRequestOptions(undefined)).toEqual({})
    expect(validateRequestOptions(undefined, { defaultTimeoutMs: 5_000 })).toEqual({ timeoutMs: 5_000 })

    const missingRequired = validateRequestOptions(undefined, {
        required: true,
        objectMessage: "Download options must be an object",
    })
    expect(missingRequired).toBeInstanceOf(InputValidationFailure)
    expect((missingRequired as InputValidationFailure).detail).toEqual({
        path: "options",
        constraint: "type",
        explanation: "Download options must be an object",
    })

    for (const badObject of [null, [], "fast", 123]) {
        const result = validateRequestOptions(badObject)
        expect(result).toBeInstanceOf(InputValidationFailure)
        expect((result as InputValidationFailure).detail).toMatchObject({ path: "options", constraint: "type" })
    }

    const unknownKey = validateRequestOptions({ timeoutMillis: 1_000 }, { label: "the custom options" })
    expect(unknownKey).toBeInstanceOf(InputValidationFailure)
    expect((unknownKey as InputValidationFailure).detail).toMatchObject({
        path: "options",
        constraint: "allowedFields",
    })
    expect((unknownKey as InputValidationFailure).detail.explanation).toContain("timeoutMs")

    const badTimeout = validateRequestOptions(
        { timeoutMs: maximumTimerMs + 1 },
        { timeoutPath: "timeoutMs", timeoutMessage: "Custom timeout message" },
    )
    expect(badTimeout).toBeInstanceOf(InputValidationFailure)
    expect((badTimeout as InputValidationFailure).detail).toEqual({
        path: "timeoutMs",
        constraint: "range",
        explanation: "Custom timeout message",
    })

    const badSignal = validateRequestOptions(
        { signal: { aborted: false } },
        { validateSignal: true, signalMessage: "Custom signal message" },
    )
    expect(badSignal).toBeInstanceOf(InputValidationFailure)
    expect((badSignal as InputValidationFailure).detail).toEqual({
        path: "options.signal",
        constraint: "type",
        explanation: "Custom signal message",
    })

    const controller = new AbortController()
    expect(
        validateRequestOptions(
            { timeoutMs: 2_500, signal: controller.signal, auditReason: "  tidy  " },
            {
                keys: ["timeoutMs", "signal", "auditReason"],
                validateSignal: true,
                validateAuditReason: true,
            },
        ),
    ).toEqual({
        timeoutMs: 2_500,
        signal: controller.signal,
        auditReason: "tidy",
    })
})

test("validateRequestOptions reads each getter property at most once", () => {
    const controller = new AbortController()
    const reads = { timeoutMs: 0, signal: 0, auditReason: 0 }
    const input = {}
    Object.defineProperties(input, {
        timeoutMs: {
            enumerable: true,
            get() {
                reads.timeoutMs++
                return 1_500
            },
        },
        signal: {
            enumerable: true,
            get() {
                reads.signal++
                return controller.signal
            },
        },
        auditReason: {
            enumerable: true,
            get() {
                reads.auditReason++
                return "once"
            },
        },
    })

    const validated = validateRequestOptions(input, {
        keys: ["timeoutMs", "signal", "auditReason"],
        validateSignal: true,
        validateAuditReason: true,
    })
    expect(validated).toEqual({ timeoutMs: 1_500, signal: controller.signal, auditReason: "once" })
    expect(reads).toEqual({ timeoutMs: 1, signal: 1, auditReason: 1 })
})
