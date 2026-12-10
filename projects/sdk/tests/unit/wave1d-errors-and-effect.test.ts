import { inspect as nodeInspect } from "node:util"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { describe, expect, test } from "vitest"
import {
    ApplicationError,
    AssetUrlError,
    AttachmentDownloadError,
    CancelledError,
    ClientClosedError,
    ConfigurationError,
    ConnectionError,
    ConnectionTimeoutError,
    GuildOperationError,
    HelperError,
    MemberChunkError,
    MessageError,
    MessageOperationError,
    RateLimitError,
    SdkDefect,
    ShardConnectionError,
    errors,
} from "../../src/index.js"
import { errors as nativeErrors, ignoreNotFound, notFoundToUndefined } from "../../src/effect.js"

describe("FluxerlyError custom Node inspect", () => {
    test("formats name, code, message, hint, retry guidance and API validation errors cleanly", () => {
        const err = new MessageError({
            reason: "rejected",
            outcome: "rejected",
            status: 400,
            apiError: {
                code: "invalidFormBody",
                providerCode: "INVALID_FORM_BODY",
                explanation: "Fluxer rejected one or more fields",
                validationErrors: [
                    {
                        path: "content",
                        providerCode: "MESSAGE_CONTENT_TOO_LONG",
                        explanation: "Message content exceeds the server limit",
                    },
                ],
            },
        })
        const output = nodeInspect(err)
        expect(output).toContain("MessageError [message.send.rejected]:")
        expect(output).toContain("Hint:")
        expect(output).toContain("Retry: Do not retry unchanged")
        expect(output).toContain("Validation:")
        expect(output).toContain("content: Message content exceeds the server limit (MESSAGE_CONTENT_TOO_LONG)")
        expect(err.toJSON()).toMatchObject({ _tag: "MessageError", code: "message.send.rejected" })
    })

    test("formats local inputValidation details and retry waits safely while masking credentials", () => {
        const inputErr = new MessageError({
            reason: "input",
            outcome: "notDispatched",
            inputValidation: {
                path: "content",
                constraint: "required",
                explanation: "A message must contain visible content",
            },
        })
        const inputInspect = nodeInspect(inputErr)
        expect(inputInspect).toContain("Validation:")
        expect(inputInspect).toContain("content: A message must contain visible content (required)")

        const rateLimited = new RateLimitError("http", 2_500)
        expect(nodeInspect(rateLimited)).toContain("Retry: Safe to retry after 2500 ms")

        const appErr = new ApplicationError(
            "handler",
            new Error("Authorization: Bearer secret-canary-value-1234567890"),
        )
        const appInspect = nodeInspect(appErr)
        expect(appInspect).not.toContain("secret-canary-value-1234567890")
        expect(appInspect).toContain("[redacted]")

        // Circular ShardConnectionError and throwing getters never crash custom Node inspection or toJSON
        const circularShard = new ShardConnectionError(0, rateLimited)
        Object.defineProperty(circularShard, "failure", { value: circularShard, configurable: true })
        expect(() => nodeInspect(circularShard)).not.toThrow()

        const secretHintErr = new ConfigurationError("token", "Invalid", {
            hint: "Do not use Bearer secret-hint-canary-987654321",
        })
        const json = secretHintErr.toJSON()
        expect(json.hint).not.toContain("secret-hint-canary-987654321")
        expect(json.hint).toContain("[redacted]")
    })
})

describe("FluxerlyError runtime Effect.gen yieldability", () => {
    test("yield* of a FluxerlyError fails with the exact error in the Effect failure channel", () => {
        const err = new MessageOperationError({
            operation: "fetch",
            reason: "notFound",
            outcome: "rejected",
            status: 404,
        })
        const exit = Effect.runSyncExit(
            Effect.gen(function* () {
                // Runtime yieldability via Symbol.iterator attached by /effect without leaking Effect types to default .d.ts
                return yield* err as unknown as Effect.Effect<never, MessageOperationError>
            }),
        )
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
            expect(Cause.squash(exit.cause)).toBe(err)
            expect(nativeErrors.isNotFound(exit.cause)).toBe(true)
        }
    })
})

describe("errors.inspect, isMissingPermissions, isRateLimited, reason and classifyWrite", () => {
    test("errors.inspect returns a frozen PII-free ErrorSummary for SDK errors, defects, Causes and arbitrary values", () => {
        const rateLimitErr = new MessageError({
            reason: "rateLimit",
            outcome: "rejected",
            status: 429,
            retryAfterMs: 1_500,
            apiError: {
                code: "rateLimited",
                providerCode: "RATE_LIMITED",
                explanation: "Rate limited by Fluxer",
            },
        })
        const summary = errors.inspect(rateLimitErr)
        expect(Object.isFrozen(summary)).toBe(true)
        expect(Object.keys(summary).sort()).toEqual([
            "apiCode",
            "code",
            "isDefect",
            "outcome",
            "reason",
            "retryAfterMs",
            "retryable",
            "status",
            "tag",
        ])
        expect(summary).toEqual({
            tag: "MessageError",
            code: "message.send.rateLimit",
            reason: "rateLimit",
            outcome: "rejected",
            status: 429,
            apiCode: "rateLimited",
            retryable: true,
            retryAfterMs: 1_500,
            isDefect: false,
        })

        // Arbitrary Error text/messages never appear in ErrorSummary
        const rawErr = new Error("Bearer very-secret-token-value-123456")
        const rawSummary = errors.inspect(rawErr)
        expect(rawSummary).toEqual({
            tag: undefined,
            code: undefined,
            reason: undefined,
            outcome: undefined,
            status: undefined,
            apiCode: undefined,
            retryable: false,
            retryAfterMs: undefined,
            isDefect: true,
        })
        expect(JSON.stringify(rawSummary)).not.toContain("very-secret-token-value")

        // SdkDefect and ApplicationError set isDefect: true
        expect(errors.inspect(new SdkDefect("guilds.get", [])).isDefect).toBe(true)
        expect(errors.inspect(new ApplicationError("handler", new Error("boom"))).isDefect).toBe(true)

        // Effect Causes: Fail vs Die vs Interrupt
        const failCause = Cause.fail(rateLimitErr)
        expect(errors.inspect(failCause)).toEqual(summary)
        const dieCause = Cause.die(new Error("crash"))
        expect(errors.inspect(dieCause).isDefect).toBe(true)
        expect(errors.inspect(dieCause).tag).toBeUndefined()
        expect(errors.inspect(Cause.interrupt(1)).isDefect).toBe(true)

        // Cause.die(sdkError) surfaces fixed SDK identity while keeping defect semantics
        const dieConfig = errors.inspect(Cause.die(new ConfigurationError("token", "Missing token")))
        expect(dieConfig).toEqual({
            tag: "ConfigurationError",
            code: "configuration.invalid",
            reason: undefined,
            outcome: undefined,
            status: undefined,
            apiCode: undefined,
            retryable: false,
            retryAfterMs: undefined,
            isDefect: true,
        })
        const dieClosed = errors.inspect(Cause.die(new ClientClosedError({ outcome: "notDispatched" })))
        expect(dieClosed).toEqual({
            tag: "ClientClosedError",
            code: "client.closed",
            reason: undefined,
            outcome: undefined,
            status: undefined,
            apiCode: undefined,
            retryable: false,
            retryAfterMs: undefined,
            isDefect: true,
        })

        // Hostile proxy never throws
        const hostile = new Proxy(
            {},
            {
                getPrototypeOf() {
                    throw new Error("no prototype")
                },
            },
        )
        expect(errors.inspect(hostile).isDefect).toBe(true)
    })

    test("errors.isMissingPermissions matches missingPermissions, missingAccess, requiredPermissions and bare 403 while excluding MFA and non-permission 403s", () => {
        const permErr = new GuildOperationError({
            operation: "guilds.edit",
            reason: "rejected",
            outcome: "rejected",
            status: 403,
            apiError: {
                code: "missingPermissions",
                providerCode: "MISSING_PERMISSIONS",
                explanation: "Missing required permissions",
            },
        })
        const accessErr = new GuildOperationError({
            operation: "guilds.get",
            reason: "rejected",
            outcome: "rejected",
            status: 403,
            apiError: {
                code: "missingAccess",
                providerCode: "MISSING_ACCESS",
                explanation: "Missing channel or guild access",
            },
        })
        const mfaErr = new GuildOperationError({
            operation: "guilds.edit",
            reason: "rejected",
            outcome: "rejected",
            status: 400,
            apiError: {
                code: "twoFactorRequired",
                providerCode: "TWO_FACTOR_REQUIRED",
                explanation: "Two-factor authentication is required",
            },
        })
        const commDisabledErr = new MessageError({
            reason: "rejected",
            outcome: "rejected",
            status: 403,
            apiError: {
                code: "communicationDisabled",
                providerCode: "COMMUNICATION_DISABLED",
                explanation: "Communication is disabled",
            },
        })
        const cannotDmErr = new MessageError({
            reason: "rejected",
            outcome: "rejected",
            status: 403,
            apiError: {
                code: "cannotSendMessagesToUser",
                providerCode: "CANNOT_SEND_MESSAGES_TO_USER",
                explanation: "Cannot send messages to user",
            },
        })
        const unrecognizedProvider403 = new GuildOperationError({
            operation: "guilds.edit",
            reason: "rejected",
            outcome: "rejected",
            status: 403,
            providerCode: "FUTURE_POLICY_BLOCK",
        })
        const attachment403 = new AttachmentDownloadError({ reason: "response", status: 403 })
        const bare403 = new MessageError({ reason: "rejected", outcome: "rejected", status: 403 })
        const localRequiredPerms = Object.assign(
            new GuildOperationError({
                operation: "roles.edit",
                reason: "rejected",
                outcome: "notDispatched",
                status: null,
            }),
            { details: Object.freeze({ requiredPermissions: Object.freeze(["ManageRoles"]) }) },
        )
        const notFound = new MessageOperationError({
            operation: "fetch",
            reason: "notFound",
            outcome: "rejected",
            status: 404,
        })

        expect(errors.isMissingPermissions(permErr)).toBe(true)
        expect(errors.isMissingPermissions(accessErr)).toBe(true)
        expect(errors.isMissingPermissions(bare403)).toBe(true)
        expect(errors.isMissingPermissions(localRequiredPerms)).toBe(true)
        expect(errors.isMissingPermissions(Cause.fail(permErr))).toBe(true)
        expect(errors.isMissingPermissions(mfaErr)).toBe(false)
        expect(errors.isMissingPermissions(Cause.fail(mfaErr))).toBe(false)
        expect(errors.isMissingPermissions(commDisabledErr)).toBe(false)
        expect(errors.isMissingPermissions(cannotDmErr)).toBe(false)
        expect(errors.isMissingPermissions(unrecognizedProvider403)).toBe(false)
        expect(errors.isMissingPermissions(attachment403)).toBe(false)
        expect(errors.isMissingPermissions(Cause.die(permErr))).toBe(false)
        expect(errors.isMissingPermissions(notFound)).toBe(false)
        expect(errors.isMissingPermissions(new Error("403"))).toBe(false)
    })

    test("errors.isRateLimited matches HTTP 429, RateLimitError, ShardConnectionError and MemberChunkError rateLimit", () => {
        const localLimit = new RateLimitError("gateway", 5_000)
        const shardLimit = new ShardConnectionError(0, localLimit)
        const http429 = new MessageError({ reason: "rateLimit", outcome: "rejected", status: 429, retryAfterMs: 1_000 })
        const chunkLimit = new MemberChunkError({ reason: "rateLimit", retryAfterMs: 2_000 })
        const chunkTimeout = new MemberChunkError({ reason: "timeout" })

        expect(errors.isRateLimited(localLimit)).toBe(true)
        expect(errors.isRateLimited(shardLimit)).toBe(true)
        expect(errors.isRateLimited(http429)).toBe(true)
        expect(errors.isRateLimited(chunkLimit)).toBe(true)
        expect(errors.isRateLimited(Cause.fail(chunkLimit))).toBe(true)
        expect(errors.isRateLimited(Cause.die(localLimit))).toBe(false)
        expect(errors.isRateLimited(chunkTimeout)).toBe(false)
        expect(errors.isRateLimited(new Error("429"))).toBe(false)
    })

    test("errors.reason extracts reason strings across SDK errors, ShardConnectionError and Effect Causes", () => {
        const msgErr = new MessageError({ reason: "timeout", outcome: "unknown" })
        const chunkErr = new MemberChunkError({ reason: "rateLimit", retryAfterMs: 500 })
        const helperErr = new HelperError("format.duration", "time")
        const shardErr = new ShardConnectionError(1, new ConnectionError("gateway", "closed", 1006))

        expect(errors.reason(msgErr)).toBe("timeout")
        expect(errors.reason(chunkErr)).toBe("rateLimit")
        expect(errors.reason(helperErr)).toBe("time")
        expect(errors.reason(Cause.fail(msgErr))).toBe("timeout")
        expect(errors.reason(Cause.die(msgErr))).toBeUndefined()
        expect(errors.reason(shardErr)).toBe("closed")
        expect(errors.reason(new ClientClosedError())).toBeUndefined()
        expect(errors.reason(new Error("plain"))).toBeUndefined()
    })

    test("errors.classifyWrite classifies writes into retry, rejected and uncertain accurately", () => {
        expect(
            errors.classifyWrite(
                new MessageError({ reason: "rateLimit", outcome: "rejected", status: 429, retryAfterMs: 1_000 }),
            ),
        ).toBe("retry")
        expect(errors.classifyWrite(new MessageError({ reason: "busy", outcome: "notDispatched" }))).toBe("retry")
        expect(
            errors.classifyWrite(
                new MessageError({
                    reason: "rejected",
                    outcome: "rejected",
                    status: 503,
                    retryAfterMs: 5_000,
                    uploadSlotsBusy: true,
                }),
            ),
        ).toBe("retry")
        expect(errors.classifyWrite(new ConnectionTimeoutError(5_000))).toBe("retry")

        expect(errors.classifyWrite(new MessageError({ reason: "input", outcome: "notDispatched" }))).toBe("rejected")
        expect(errors.classifyWrite(new MessageError({ reason: "rejected", outcome: "rejected", status: 403 }))).toBe(
            "rejected",
        )
        expect(
            errors.classifyWrite(
                new MessageOperationError({
                    operation: "delete",
                    reason: "notFound",
                    outcome: "rejected",
                    status: 404,
                }),
            ),
        ).toBe("rejected")
        expect(
            errors.classifyWrite(
                new MessageError({ reason: "rateLimit", outcome: "rejected", status: 429, streamUsed: true }),
            ),
        ).toBe("rejected")
        expect(errors.classifyWrite(new ClientClosedError({ outcome: "notDispatched" }))).toBe("rejected")
        expect(errors.classifyWrite(new ConfigurationError("token", "Missing token"))).toBe("rejected")
        expect(errors.classifyWrite(new HelperError("format.duration", "time"))).toBe("rejected")
        expect(errors.classifyWrite(new AssetUrlError("assets.avatar", "target"))).toBe("rejected")

        expect(errors.classifyWrite(new MessageError({ reason: "network", outcome: "unknown" }))).toBe("uncertain")
        expect(errors.classifyWrite(new MessageError({ reason: "timeout", outcome: "unknown" }))).toBe("uncertain")
        expect(errors.classifyWrite(new ClientClosedError({ outcome: "unknown" }))).toBe("uncertain")
        expect(errors.classifyWrite(new CancelledError("guilds.edit"))).toBe("uncertain")
        expect(errors.classifyWrite(new SdkDefect("guilds.edit", []))).toBe("uncertain")
        expect(errors.classifyWrite(Cause.die(new Error("boom")))).toBe("uncertain")
        expect(errors.classifyWrite(new Error("plain"))).toBe("uncertain")
    })
})

describe("Effect notFoundToUndefined and ignoreNotFound combinators", () => {
    const channel404 = new MessageOperationError({
        operation: "fetch",
        reason: "notFound",
        outcome: "rejected",
        status: 404,
        apiError: {
            code: "notFound",
            providerCode: "UNKNOWN_CHANNEL",
            explanation: "Channel not found",
        },
    })
    const message404 = new MessageOperationError({
        operation: "fetch",
        reason: "notFound",
        outcome: "rejected",
        status: 404,
        apiError: {
            code: "notFound",
            providerCode: "UNKNOWN_MESSAGE",
            explanation: "Message not found",
        },
    })
    const forbidden403 = new MessageError({
        reason: "rejected",
        outcome: "rejected",
        status: 403,
        apiError: {
            code: "missingPermissions",
            providerCode: "MISSING_PERMISSIONS",
            explanation: "Missing permissions",
        },
    })

    test("notFoundToUndefined maps matching 404s to undefined and preserves successes, other errors and defects", () => {
        expect(Effect.runSync(Effect.succeed("ok").pipe(notFoundToUndefined()))).toBe("ok")
        expect(Effect.runSync(Effect.fail(channel404).pipe(notFoundToUndefined()))).toBeUndefined()
        expect(Effect.runSync(Effect.fail(channel404).pipe(notFoundToUndefined("channel")))).toBeUndefined()

        const wrongResource = Effect.runSyncExit(Effect.fail(message404).pipe(notFoundToUndefined("channel")))
        expect(Exit.isFailure(wrongResource)).toBe(true)
        if (Exit.isFailure(wrongResource)) expect(Cause.squash(wrongResource.cause)).toBe(message404)

        const non404 = Effect.runSyncExit(Effect.fail(forbidden403).pipe(notFoundToUndefined()))
        expect(Exit.isFailure(non404)).toBe(true)
        if (Exit.isFailure(non404)) expect(Cause.squash(non404.cause)).toBe(forbidden403)

        const defect = Effect.runSyncExit(Effect.die(channel404).pipe(notFoundToUndefined()))
        expect(Exit.isFailure(defect)).toBe(true)
        if (Exit.isFailure(defect)) expect(Cause.hasDies(defect.cause)).toBe(true)

        expect(() => notFoundToUndefined("nope" as never)).toThrow(HelperError)
    })

    test("ignoreNotFound swallows matching 404s as void and preserves other errors and defects", () => {
        expect(Effect.runSync(Effect.succeed(42).pipe(ignoreNotFound()))).toBeUndefined()
        expect(Effect.runSync(Effect.fail(message404).pipe(ignoreNotFound("message")))).toBeUndefined()

        const wrongResource = Effect.runSyncExit(Effect.fail(channel404).pipe(ignoreNotFound("message")))
        expect(Exit.isFailure(wrongResource)).toBe(true)

        const non404 = Effect.runSyncExit(Effect.fail(forbidden403).pipe(ignoreNotFound()))
        expect(Exit.isFailure(non404)).toBe(true)

        expect(() => ignoreNotFound("nope" as never)).toThrow(HelperError)
    })
})
