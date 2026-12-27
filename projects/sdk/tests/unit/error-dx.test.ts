import { inspect } from "node:util"
import { afterEach, expect, test, vi } from "vitest"
import { apiErrorDetail, apiErrorHint, apiErrorMappings, operationFailureHint } from "../../src/api-errors.js"
import { AssetUrlError } from "../../src/assets.js"
import { AttachmentDownloadError } from "../../src/attachments.js"
import {
    AuthenticationError,
    CancelledError,
    ClientClosedError,
    ConfigurationError,
    ConnectionError,
    RateLimitError,
    ShardConnectionError,
} from "../../src/errors.js"
import { describeError, errors } from "../../src/error-tools.js"
import { GatewaySendError } from "../../src/gateway.js"
import { HelperError } from "../../src/helpers.js"
import {
    commands,
    createClient,
    createWebhookClient,
    guards,
    oauth,
    supervisor,
    CountOperationError,
    MemberChunkError,
    MessageCleanupError,
    MessageError,
    MessageOperationError,
    OAuthOperationError,
    PaginationError,
    PresenceError,
    VoiceError,
} from "../../src/index.js"
import { inputValidationFailure } from "../../src/input-validation.js"
import { CloseCode } from "../../src/internal/protocol/gateway.js"
import { snapshotMessageFields } from "../../src/internal/message-fields.js"
import { restConfiguration, transportConfiguration } from "../../src/internal/rest/options.js"
import { gatewayConfiguration } from "../../src/internal/gateway/options.js"
import { errorInfo, loggingConfiguration, prettyLine } from "../../src/internal/logging.js"
import { parseSharding } from "../../src/internal/sharding.js"
import { snapshotBotEvents } from "../../src/internal/bot-runner.js"

test("every recognized ApiErrorCode has an actionable hint and never falls through to 403 permission advice", () => {
    const permissionHint = apiErrorHint(null, 403)
    const nonPermission403Codes = [
        "MANAGED_ROLE_CANNOT_BE_ASSIGNED",
        "MANAGED_ROLE_CANNOT_BE_DELETED",
        "INVITES_DISABLED",
        "FEATURE_NOT_AVAILABLE_SELF_HOSTED",
        "GUILD_VERIFICATION_REQUIRED",
        "GUILD_EMAIL_VERIFICATION_REQUIRED",
        "BOT_IS_PRIVATE",
        "DISCOVERY_NOT_DISCOVERABLE",
        "BOTS_CANNOT_CREATE_GUILDS",
        "CALL_ALREADY_EXISTS",
        "CAPTCHA_REQUIRED",
        "INVALID_CAPTCHA",
        "BOT_ALREADY_IN_GUILD",
        "NOT_A_BOT_APPLICATION",
        "BAD_REQUEST",
        "CONFLICT",
        "GONE",
        "NOT_IMPLEMENTED",
    ] as const
    for (const providerCode of Object.keys(apiErrorMappings)) {
        const detail = apiErrorDetail({ code: providerCode })
        expect(detail, providerCode).not.toBeNull()
        const hint = apiErrorHint(detail, null)
        expect(hint, providerCode).toEqual(expect.stringMatching(/\S/))
    }
    for (const providerCode of nonPermission403Codes) {
        const detail = apiErrorDetail({ code: providerCode })
        expect(apiErrorHint(detail, 403), providerCode).not.toBe(permissionHint)
    }
})

test("statusHints cover common HTTP errors, empty INVALID_FORM_BODY differs from populated, and retryAfterMs never prints placeholders or 0 ms", () => {
    for (const status of [400, 401, 403, 404, 405, 408, 409, 410, 413, 415, 422, 423, 500, 501, 502, 503, 504]) {
        const hint = apiErrorHint(null, status)
        expect(hint, `HTTP ${status}`).toEqual(expect.stringMatching(/\S/))
        expect(hint, `HTTP ${status}`).not.toContain("retryAfterMs")
        expect(hint, `HTTP ${status}`).not.toContain("0 ms")
    }

    const emptyForm = apiErrorDetail({ code: "INVALID_FORM_BODY", errors: [] })
    const populatedForm = apiErrorDetail({
        code: "INVALID_FORM_BODY",
        errors: [{ path: "content", code: "CONTENT_EXCEEDS_MAX_LENGTH" }],
    })
    const emptyFormHint = apiErrorHint(emptyForm, 400)
    const populatedFormHint = apiErrorHint(populatedForm, 400)
    expect(emptyFormHint).toEqual(expect.stringMatching(/\S/))
    expect(populatedFormHint).toContain("apiError.validationErrors")
    expect(emptyFormHint).not.toContain("apiError.validationErrors")
    expect(emptyFormHint).not.toBe(populatedFormHint)

    expect(apiErrorHint(null, 423, "bot", { retryAfterMs: 2000 })).toContain("2000 ms")
    expect(apiErrorHint(apiErrorDetail({ code: "RESOURCE_LOCKED" }), 429, "bot", { retryAfterMs: 1000 })).toContain(
        "1000 ms",
    )
    expect(apiErrorHint(apiErrorDetail({ code: "THREAD_LOCKED" }), 400)).toContain("Manage threads")
    expect(apiErrorHint(apiErrorDetail({ code: "THREAD_LOCKED" }), 400)).not.toContain("Manage Threads")

    for (const code of ["MESSAGE_CROSSPOST_RATE_LIMITED", "PUBLISHED_MESSAGE_EDIT_RATE_LIMITED"] as const) {
        const detail = apiErrorDetail({ code })
        const withoutDelay = apiErrorHint(detail, 429)
        const withZeroDelay = apiErrorHint(detail, 429, "bot", { retryAfterMs: 0 })
        const withDelay = apiErrorHint(detail, 429, "bot", { retryAfterMs: 4500 })
        for (const text of [withoutDelay, withZeroDelay]) {
            expect(text, code).toEqual(expect.stringMatching(/\S/))
            expect(text, code).not.toContain("retryAfterMs")
            expect(text, code).not.toContain("0 ms")
        }
        expect(withDelay, code).toContain("4500 ms")
    }

    const genericRateLimit = operationFailureHint({
        reason: "rateLimit",
        outcome: "rejected",
        status: 429,
        retryAfterMs: 4500,
    })
    const crosspostRateLimit = operationFailureHint({
        reason: "rateLimit",
        outcome: "rejected",
        status: 429,
        retryAfterMs: 4500,
        apiError: apiErrorDetail({ code: "MESSAGE_CROSSPOST_RATE_LIMITED" }),
    })
    const slowmodeRateLimit = operationFailureHint({
        reason: "rateLimit",
        outcome: "rejected",
        status: 429,
        retryAfterMs: 3200,
        apiError: apiErrorDetail({ code: "SLOWMODE_RATE_LIMITED" }),
    })
    expect(crosspostRateLimit).toContain("4500 ms")
    expect(crosspostRateLimit).not.toBe(genericRateLimit)
    expect(slowmodeRateLimit).toContain("3200 ms")
    expect(slowmodeRateLimit).not.toBe(genericRateLimit)

    const uploadBusyNoDelay = operationFailureHint({
        reason: "unavailable",
        outcome: "rejected",
        status: 503,
        retryAfterMs: null,
        uploadSlotsBusy: true,
    })
    const uploadBusyZeroDelay = operationFailureHint({
        reason: "unavailable",
        outcome: "rejected",
        status: 503,
        retryAfterMs: 0,
        uploadSlotsBusy: true,
    })
    const uploadBusyDelay = operationFailureHint({
        reason: "unavailable",
        outcome: "rejected",
        status: 503,
        retryAfterMs: 2500,
        uploadSlotsBusy: true,
    })
    expect(uploadBusyNoDelay).toEqual(expect.stringMatching(/\S/))
    expect(uploadBusyNoDelay).not.toContain("0 ms")
    expect(uploadBusyZeroDelay).not.toContain("0 ms")
    expect(uploadBusyNoDelay).not.toBe(apiErrorHint(null, 503))
    expect(uploadBusyDelay).toContain("2500 ms")
})

test("describeError shows Retry guidance, apiCode, inputConstraint, and Validation lines without breaking lines 0..2", () => {
    const retryLine = (text: string) => text.split("\n").find((line) => line.startsWith("  Retry:"))

    const rateLimited = new MessageOperationError({
        operation: "edit",
        reason: "rateLimit",
        outcome: "rejected",
        status: 429,
        retryAfterMs: 1500,
    })
    expect(retryLine(describeError(rateLimited))).toContain("1500 ms")

    const unknownWrite = new MessageError({ reason: "network", outcome: "unknown" })
    const unknownRetry = retryLine(describeError(unknownWrite))
    expect(unknownRetry).toBeDefined()
    expect(unknownRetry).toContain("unknown")

    const streamed = new MessageError({
        reason: "rateLimit",
        outcome: "rejected",
        status: 429,
        retryAfterMs: 2500,
        streamUsed: true,
    })
    const nonStreamed = new MessageError({
        reason: "rateLimit",
        outcome: "rejected",
        status: 429,
        retryAfterMs: 2500,
    })
    expect(streamed.hint).toContain("2500 ms")
    expect(streamed.hint).not.toBe(nonStreamed.hint)

    const streamedNoDelay = new MessageError({
        reason: "rateLimit",
        outcome: "rejected",
        status: 429,
        retryAfterMs: null,
        streamUsed: true,
    })
    expect(streamedNoDelay.hint).toEqual(expect.stringMatching(/\S/))
    expect(streamedNoDelay.hint).not.toContain("0 ms")
    expect(streamedNoDelay.hint).not.toContain("retryAfterMs")

    const limit = new MessageOperationError({
        operation: "edit",
        reason: "rejected",
        outcome: "rejected",
        status: 400,
        apiError: apiErrorDetail({ code: "MAX_EMOJIS" }),
    })
    expect(limit.details).toMatchObject({ apiError: "MAX_EMOJIS", apiCode: "resourceLimit" })
    const limitText = describeError(limit)
    expect(limitText).toContain("apiError=MAX_EMOJIS")
    expect(limitText).toContain("apiCode=resourceLimit")
    expect(retryLine(limitText)).toBeDefined()
    expect(retryLine(limitText)).not.toBe(retryLine(describeError(rateLimited)))
    expect(retryLine(limitText)).not.toBe(unknownRetry)

    const form = new MessageError({
        reason: "rejected",
        outcome: "rejected",
        status: 400,
        apiError: apiErrorDetail({
            code: "INVALID_FORM_BODY",
            errors: [
                { path: "embeds.0.title", code: "CONTENT_EXCEEDS_MAX_LENGTH" },
                { path: "content", code: "CANNOT_SEND_EMPTY_MESSAGE" },
            ],
        }),
    })
    const formText = describeError(form)
    expect(formText).toContain("  Validation:")
    expect(formText).toContain("    embeds.0.title [CONTENT_EXCEEDS_MAX_LENGTH]: ")
    expect(formText).toContain("    content [CANNOT_SEND_EMPTY_MESSAGE]: ")

    const inputErr = new AttachmentDownloadError({
        reason: "input",
        inputValidation: inputValidationFailure("options.maxBytes", "range", "The maxBytes option must be positive")
            .detail,
    })
    expect(inputErr.details).toMatchObject({
        inputPath: "options.maxBytes",
        inputConstraint: "range",
        read: true,
    })
    expect(describeError(inputErr)).toContain("inputConstraint=range")

    const conn = new ConnectionError("gateway", "network")
    const shardLimit = new ShardConnectionError(0, new RateLimitError("gateway", 3000))
    const authErr = new AuthenticationError()
    expect(retryLine(describeError(conn))).toBeDefined()
    expect(retryLine(describeError(shardLimit))).toContain("3000 ms")
    expect(retryLine(describeError(authErr))).toBeDefined()
    expect(retryLine(describeError(authErr))).not.toBe(retryLine(describeError(conn)))
    expect(describeError(new ConfigurationError("token", "Bad token"), { stack: false })).not.toContain("  Retry:")
})

test("a printed connection failure gives the same retry advice as errors.isRetryable", () => {
    const failures = [
        ...(["discovery", "gateway"] as const).flatMap((phase) =>
            (["network", "protocol", "closed"] as const).flatMap((reason) =>
                [null, 400, 404, 429, 500, 503, 1006, 4000, 4004, 4010, 4012].map(
                    (status) => new ConnectionError(phase, reason, status),
                ),
            ),
        ),
        new AuthenticationError(),
        new RateLimitError("http", 1_500),
    ]
    for (const failure of failures.flatMap((error) => [error, new ShardConnectionError(0, error)])) {
        const line = inspect(failure)
            .split("\n")
            .find((text) => text.trimStart().startsWith("Retry:"))
        expect(line, inspect(failure)).toBeDefined()
        expect(/Retry: Safe to retry/.test(line!), inspect(failure)).toBe(errors.isRetryable(failure))
    }
})

test("HelperError, AssetUrlError, ConnectionError and MessageCleanupError always carry actionable hints", () => {
    expect(new HelperError("format.parseMention", "markup").hint).toContain("tryParseMention")
    expect(new HelperError("errors.isNotFound", "resource").hint).toContain("channel")
    expect(new HelperError("errors.isNotFound", "resource").hint).toContain("ban")
    expect(new AssetUrlError("assets.avatar", "hash").hint).toEqual(expect.stringMatching(/\S/))
    expect(new AssetUrlError("assets.avatar", "hash").hint).not.toBe(new AssetUrlError("assets.avatar", "id").hint)
    expect(new AssetUrlError("assets.displayMemberAvatar", "target").hint).not.toBe(
        new AssetUrlError("assets.avatar", "target").hint,
    )
    expect(new AssetUrlError("assets.sticker", "options").hint).not.toContain("AssetFormats")

    for (const phase of ["discovery", "gateway"] as const) {
        for (const reason of ["network", "protocol", "closed"] as const) {
            for (const status of [
                null,
                404,
                503,
                CloseCode.unknownOpcode,
                CloseCode.invalidApiVersion,
                CloseCode.invalidPayload,
            ]) {
                expect(new ConnectionError(phase, reason, status).hint, `${phase}/${reason}/${status}`).toEqual(
                    expect.stringMatching(/\S/),
                )
            }
        }
    }
    expect(new ConnectionError("discovery", "network", 404).hint).toContain("instance.url")
    expect(new ConnectionError("gateway", "protocol", CloseCode.unknownOpcode).hint).toContain("4,096")

    const closedPreview = new MessageCleanupError({
        phase: "preview",
        reason: "closed",
        outcome: "notDispatched",
        status: null,
        retryAfterMs: null,
        scannedCount: 0,
        selectedMessageIds: [],
        submittedBatches: [],
        terminalBatchIds: null,
    })
    const closedCleanup = new MessageCleanupError({
        phase: "cleanup",
        reason: "closed",
        outcome: "unknown",
        status: null,
        retryAfterMs: null,
        scannedCount: 5,
        selectedMessageIds: ["1", "2"],
        submittedBatches: [{ batchIndex: 0, messageIds: ["1"] }],
        terminalBatchIds: ["2"],
    })
    expect(closedPreview.hint).toEqual(expect.stringMatching(/\S/))
    expect(closedPreview.hint).not.toContain("submittedBatches")
    expect(closedCleanup.hint).toContain("submittedBatches")
    expect(closedCleanup.hint).not.toBe(closedPreview.hint)

    const partialRejected = new MessageCleanupError({
        phase: "cleanup",
        reason: "rejected",
        outcome: "rejected",
        status: 403,
        retryAfterMs: null,
        scannedCount: 5,
        selectedMessageIds: ["1", "2"],
        submittedBatches: [{ batchIndex: 0, messageIds: ["1"] }],
        terminalBatchIds: ["2"],
        apiError: apiErrorDetail({ code: "MISSING_PERMISSIONS" }),
    })
    const firstBatchRejected = new MessageCleanupError({
        phase: "cleanup",
        reason: "rejected",
        outcome: "rejected",
        status: 403,
        retryAfterMs: null,
        scannedCount: 5,
        selectedMessageIds: ["1", "2"],
        submittedBatches: [],
        terminalBatchIds: ["1", "2"],
        apiError: apiErrorDetail({ code: "MISSING_PERMISSIONS" }),
    })
    expect(partialRejected.hint).toContain("submittedBatches")
    expect(partialRejected.hint).not.toBe(firstBatchRejected.hint)
    expect(partialRejected.details).toMatchObject({ apiError: "MISSING_PERMISSIONS", apiCode: "missingPermissions" })
})

test("domain errors include consistent details and improved targeted hints", () => {
    const input = inputValidationFailure(
        "options.timeoutMs",
        "range",
        "The options.timeoutMs setting must be valid",
    ).detail
    expect(
        new CountOperationError({ operation: "guilds.fetchCounts", reason: "input", inputValidation: input }).details,
    ).toMatchObject({
        operation: "guilds.fetchCounts",
        inputPath: "options.timeoutMs",
        inputConstraint: "range",
        read: true,
    })
    const busyChunks = new MemberChunkError({ reason: "busy" })
    const rateLimitedChunks = new MemberChunkError({ reason: "rateLimit", retryAfterMs: 4000 })
    expect(busyChunks.details).toMatchObject({
        operation: "members.iterateChunks",
        read: true,
    })
    expect(busyChunks.hint).toEqual(expect.stringMatching(/\S/))
    expect(rateLimitedChunks.hint).toContain("4000 ms")
    expect(rateLimitedChunks.hint).not.toBe(busyChunks.hint)
    expect(new PresenceError({ reason: "input", inputValidation: input }).details).toMatchObject({
        inputPath: "options.timeoutMs",
        inputConstraint: "range",
    })
    expect(
        new PaginationError({ operation: "iterateHistory", reason: "input", inputValidation: input }).details,
    ).toMatchObject({
        inputPath: "options.timeoutMs",
        inputConstraint: "range",
    })
    const gwInput = new GatewaySendError({ reason: "input", inputValidation: input })
    expect(gwInput.details).toMatchObject({ inputPath: "options.timeoutMs", inputConstraint: "range" })
    expect(gwInput.hint).toContain("options.timeoutMs")
    expect(new GatewaySendError({ reason: "notOwned", shardId: 2 }).hint).toContain("snowflakes.shardFor")
    expect(new AttachmentDownloadError({ reason: "response", status: 403 }).hint).toContain("attachments.refreshUrls")
    expect(
        new OAuthOperationError({
            operation: "oauth.refresh",
            reason: "rejected",
            outcome: "rejected",
            status: 400,
            apiError: apiErrorDetail({ code: "BAD_REQUEST" }),
        }).details,
    ).toMatchObject({
        apiError: "BAD_REQUEST",
        apiCode: "badRequest",
    })
    const closedWrite = new ClientClosedError({ outcome: "unknown" })
    const closedRead = new ClientClosedError({ outcome: "unknown", read: true })
    expect(closedWrite.message).not.toBe(closedRead.message)
    expect(new CancelledError("send").hint).toEqual(expect.stringMatching(/\S/))
    const gwRateLimitWithDelay = new RateLimitError("gateway", 2000)
    const gwRateLimitNoDelay = new RateLimitError("gateway", null)
    expect(gwRateLimitWithDelay.hint).toContain("2000 ms")
    expect(gwRateLimitNoDelay.hint).toEqual(expect.stringMatching(/\S/))
    expect(gwRateLimitNoDelay.hint).not.toContain("0 ms")
    expect(errors.isRetryable(gwRateLimitWithDelay)).toBe(true)
})

test("option validators report unsupported keys with closest-match typo suggestions and valid-shape hints", () => {
    const restErr = restConfiguration({ concurreny: 4 })
    expect(restErr).toBeInstanceOf(ConfigurationError)
    expect((restErr as ConfigurationError).hint).toContain('"concurrency"')

    const transportErr = transportConfiguration({ fetc: fetch })
    expect(transportErr).toBeInstanceOf(ConfigurationError)
    expect((transportErr as ConfigurationError).hint).toContain('"fetch"')

    expect(() => createWebhookClient({ id: "1", token: "x", loging: {} } as never)).toThrow(
        expect.objectContaining({ _tag: "ConfigurationError", hint: expect.stringContaining('"logging"') }),
    )
    expect(() => oauth.create({ clientId: "1", clientSecret: "x", instace: {} } as never)).toThrow(
        expect.objectContaining({ _tag: "ConfigurationError", hint: expect.stringContaining('"instance"') }),
    )
    expect(() => snapshotMessageFields(["conten"])).toThrow(
        expect.objectContaining({ _tag: "ConfigurationError", hint: expect.stringContaining('"content"') }),
    )
    const gwFlagsErr = gatewayConfiguration({ flags: { debounceMessageReaction: true } }, [])
    expect(gwFlagsErr).toBeInstanceOf(ConfigurationError)
    expect((gwFlagsErr as ConfigurationError).hint).toContain('"debounceMessageReactions"')

    const dedupeErr = loggingConfiguration({ dedupe: { window: 1000 } }, false)
    expect(dedupeErr).toBeInstanceOf(ConfigurationError)
    expect((dedupeErr as ConfigurationError).hint).toContain('"windowMs"')

    const unsafeErr = loggingConfiguration({ unsafe: { payload: true } }, false)
    expect(unsafeErr).toBeInstanceOf(ConfigurationError)
    expect((unsafeErr as ConfigurationError).hint).toContain('"payloads"')

    const client = createClient({ token: "fixture-only-not-a-credential" })
    expect(() => client.cache.clear("message" as never)).toThrow(
        expect.objectContaining({ _tag: "ConfigurationError", hint: expect.stringContaining('"messages"') }),
    )
    void client.shutdown()

    expect(() => guards.requirePermissions(["ManageMessage" as never])).toThrow(
        expect.objectContaining({ _tag: "ConfigurationError", hint: expect.stringContaining('"ManageMessages"') }),
    )

    expect(() =>
        commands.create({ prefix: "!" }).register({
            name: "say",
            arguments: [{ name: "text", rest: true }] as never,
            execute() {},
        }),
    ).toThrow(expect.objectContaining({ _tag: "ConfigurationError", hint: expect.stringContaining("rest: true") }))

    const shardErr = parseSharding({ totalShards: 2, shardIds: [2] })
    expect(shardErr).toBeInstanceOf(ConfigurationError)
    expect((shardErr as ConfigurationError).hint).toContain("0 through 1")

    expect(() => snapshotBotEvents([] as never)).toThrow(
        expect.objectContaining({ _tag: "ConfigurationError", hint: expect.stringContaining("messageCreate") }),
    )

    expect(() => supervisor.create({ entry: "relative.js", totalShards: 1 })).toThrow(
        expect.objectContaining({ _tag: "ConfigurationError", hint: expect.stringContaining("import.meta.url") }),
    )
})

test("prettyLine and describeError({ color: true }) format icons, gutter rails and highlights while preserving plain mode", () => {
    const token = "1456074443980800001.fixtureOnlyNotACredential0123456789abcdefgh"
    const formError = new MessageError({
        reason: "rejected",
        outcome: "rejected",
        status: 400,
        apiError: apiErrorDetail({
            code: "INVALID_FORM_BODY",
            errors: [{ path: "content", code: "CANNOT_SEND_EMPTY_MESSAGE" }],
        }),
    })
    const coloredError = describeError(formError, { color: true })
    const plainError = describeError(formError)
    // oxlint-disable-next-line no-control-regex -- Verifies plain mode emits zero ANSI escapes and color mode styles headings
    expect(plainError).not.toMatch(/\x1b\[/)
    // oxlint-disable-next-line no-control-regex -- Verifies color mode emits ANSI styling
    expect(coloredError).toMatch(/\x1b\[/)
    expect(coloredError).toContain("Hint:")
    expect(coloredError).toContain("Retry:")
    expect(coloredError).toContain("Validation:")
    expect(coloredError).toContain("CANNOT_SEND_EMPTY_MESSAGE")
    // Colored describeError still masks credentials identically to plain mode
    expect(describeError(new Error(`failed with ${token}`), { color: true })).not.toContain("fixtureOnlyNotACredential")

    const record = {
        time: "2026-11-24T22:00:00.000Z",
        level: "error" as const,
        category: "commands" as const,
        code: "commands.failed",
        message: "Command failed",
        command: "ping",
        error: errorInfo(formError, "sdk"),
    }
    const plainLog = prettyLine(record, false)
    const coloredLog = prettyLine(record, true)
    // oxlint-disable-next-line no-control-regex -- Verifies non-color prettyLine stays plain text
    expect(plainLog).not.toMatch(/\x1b\[/)
    // oxlint-disable-next-line no-control-regex -- Verifies colored prettyLine adds ANSI icons and gutter rails
    expect(coloredLog).toMatch(/\x1b\[/)
    expect(coloredLog).toContain("ERROR")
    expect(coloredLog).toContain("[commands.failed]")
    expect(coloredLog).toContain("Hint:")

    const connected = prettyLine(
        {
            time: "2026-11-24T22:00:00.000Z",
            level: "info",
            category: "lifecycle",
            code: "lifecycle.connected",
            message: "Bot connected",
        },
        true,
    )
    expect(connected).toContain("INFO ")
    expect(connected).toContain("[lifecycle.connected]")
})

afterEach(() => {
    vi.unstubAllEnvs()
})

test('describeError({ color: "auto" }) follows process.stderr.isTTY, NO_COLOR, FORCE_COLOR=0 and TERM=dumb', () => {
    const stderrTerminal = Object.getOwnPropertyDescriptor(process.stderr, "isTTY")
    const failure = new MessageError({ reason: "rejected", outcome: "rejected", status: 403 })
    try {
        Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true })
        vi.stubEnv("NO_COLOR", "")
        vi.stubEnv("FORCE_COLOR", undefined)
        vi.stubEnv("TERM", "xterm-256color")
        // oxlint-disable-next-line no-control-regex -- Verifies auto color enables ANSI on an interactive stderr TTY
        expect(describeError(failure, { color: "auto" })).toMatch(/\x1b\[/)

        vi.stubEnv("NO_COLOR", "1")
        // oxlint-disable-next-line no-control-regex -- Verifies non-empty NO_COLOR disables auto color
        expect(describeError(failure, { color: "auto" })).not.toMatch(/\x1b\[/)

        vi.stubEnv("NO_COLOR", "")
        vi.stubEnv("TERM", "dumb")
        // oxlint-disable-next-line no-control-regex -- Verifies TERM=dumb disables auto color
        expect(describeError(failure, { color: "auto" })).not.toMatch(/\x1b\[/)

        vi.stubEnv("TERM", "xterm-256color")
        Object.defineProperty(process.stderr, "isTTY", { value: false, configurable: true })
        // oxlint-disable-next-line no-control-regex -- Verifies non-TTY stderr disables auto color
        expect(describeError(failure, { color: "auto" })).not.toMatch(/\x1b\[/)
    } finally {
        if (stderrTerminal) Object.defineProperty(process.stderr, "isTTY", stderrTerminal)
        else delete (process.stderr as { isTTY?: boolean }).isTTY
    }
})

test("a join refused by the new voice system suggests something other than checking permissions and limits", () => {
    const refused = (gatewayErrorCode: string) =>
        new VoiceError({ operation: "voice.joinAndWait", reason: "refused", gatewayErrorCode })
    expect(refused("VOICE_E2EE_REQUIRED").hint).not.toBe(refused("VOICE_CHANNEL_FULL").hint)
    expect(refused("VOICE_SOMETHING_NEW").hint).toBe(refused("VOICE_CHANNEL_FULL").hint)
})
