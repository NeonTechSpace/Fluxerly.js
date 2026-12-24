/*
 * Deterministic expect-test matrix for REST response classification.
 * Captures classifyResponse(response, context) across representative (method, status, flags, headers, body)
 * combinations and its side-effect callbacks, stored in a reviewable snapshot fixture
 */
import { afterEach, expect, test, vi } from "vitest"
import {
    classifyResponse,
    parseRetryAfterHeader,
    RestFailure,
    type ClassifyContext,
    type OperationProgress,
} from "../../src/internal/rest/classify.js"

afterEach(() => {
    vi.restoreAllMocks()
})

interface ClassifyCase {
    readonly name: string
    readonly method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT"
    readonly status: number
    readonly retriesAsRead?: boolean
    readonly upload?: boolean
    readonly multipart?: boolean
    readonly preparation?: boolean
    readonly hasFeatureFallback?: boolean
    readonly locksAfterChange?: boolean
    readonly headers?: Readonly<Record<string, string>>
    readonly body?: string | null
}

const fixedNow = 10_000

const cases: readonly ClassifyCase[] = [
    { name: "200-get-ok", method: "GET", status: 200, retriesAsRead: true, body: '{"ok":true}' },
    { name: "204-delete-ok", method: "DELETE", status: 204 },
    {
        name: "400-invalid-form-body",
        method: "POST",
        status: 400,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "INVALID_FORM_BODY", message: "Invalid Form Body" }),
    },
    {
        name: "400-unknown-provider-code",
        method: "POST",
        status: 400,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "CUSTOM_NEW_CODE", message: "Custom error" }),
    },
    {
        name: "400-plain-text",
        method: "POST",
        status: 400,
        headers: { "content-type": "text/plain" },
        body: "Bad Request",
    },
    {
        name: "401-unauthorized-get",
        method: "GET",
        status: 401,
        retriesAsRead: true,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "UNAUTHORIZED" }),
    },
    {
        name: "403-missing-permissions",
        method: "POST",
        status: 403,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "MISSING_PERMISSIONS" }),
    },
    {
        name: "403-feature-disabled-fallback",
        method: "POST",
        status: 403,
        hasFeatureFallback: true,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "FEATURE_TEMPORARILY_DISABLED" }),
    },
    {
        name: "403-feature-disabled-no-fallback",
        method: "POST",
        status: 403,
        hasFeatureFallback: false,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "FEATURE_TEMPORARILY_DISABLED" }),
    },
    {
        name: "404-get-not-found",
        method: "GET",
        status: 404,
        retriesAsRead: true,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "UNKNOWN_MESSAGE" }),
    },
    {
        name: "404-post-not-found",
        method: "POST",
        status: 404,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "UNKNOWN_CHANNEL" }),
    },
    {
        name: "404-preparation-rejected",
        method: "POST",
        status: 404,
        preparation: true,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "UNKNOWN_CHANNEL" }),
    },
    {
        name: "429-global-header",
        method: "POST",
        status: 429,
        headers: { "x-ratelimit-global": "true", "retry-after": "2" },
    },
    {
        name: "429-global-scope-and-body",
        method: "GET",
        status: 429,
        retriesAsRead: true,
        headers: { "x-ratelimit-scope": "global", "content-type": "application/json" },
        body: JSON.stringify({ global: true, retry_after: 1.5 }),
    },
    {
        name: "429-route-bucket-header",
        method: "POST",
        status: 429,
        headers: { "x-ratelimit-bucket": "abc123", "retry-after": "1" },
    },
    {
        name: "429-route-scope-user",
        method: "POST",
        status: 429,
        headers: { "x-ratelimit-scope": "user", "content-type": "application/json" },
        body: JSON.stringify({ global: false, retry_after: 0.5 }),
    },
    {
        name: "429-route-body-only",
        method: "POST",
        status: 429,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ global: false, retry_after: 1.25 }),
    },
    {
        name: "429-header-beats-shorter-body",
        method: "POST",
        status: 429,
        headers: { "x-ratelimit-bucket": "abc123", "retry-after": "3", "content-type": "application/json" },
        body: JSON.stringify({ global: false, retry_after: 0.4 }),
    },
    {
        name: "429-body-beats-shorter-header",
        method: "POST",
        status: 429,
        headers: { "x-ratelimit-bucket": "abc123", "retry-after": "1", "content-type": "application/json" },
        body: JSON.stringify({ global: false, retry_after: 2.5 }),
    },
    {
        name: "429-unidentified-proxy",
        method: "POST",
        status: 429,
        headers: { "retry-after": "2", "content-type": "text/plain" },
        body: "429 - Ratelimited",
    },
    {
        name: "429-locked-item",
        method: "PATCH",
        status: 429,
        headers: { "retry-after": "1", "content-type": "application/json" },
        body: JSON.stringify({ code: "RESOURCE_LOCKED", retry_after: 1 }),
    },
    {
        name: "429-locked-item-after-change",
        method: "DELETE",
        locksAfterChange: true,
        status: 429,
        headers: { "retry-after": "1", "content-type": "application/json" },
        body: JSON.stringify({ code: "RESOURCE_LOCKED", retry_after: 1 }),
    },
    {
        name: "429-no-retry-delay",
        method: "POST",
        status: 429,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ global: false }),
    },
    {
        name: "429-signed-upload-put",
        method: "PUT",
        status: 429,
        upload: true,
        headers: { "retry-after": "4" },
    },
    { name: "500-get-retryable", method: "GET", status: 500, retriesAsRead: true },
    { name: "500-post-not-retryable", method: "POST", status: 500 },
    { name: "502-get-retryable", method: "GET", status: 502, retriesAsRead: true },
    { name: "503-get-retryable", method: "GET", status: 503, retriesAsRead: true },
    { name: "504-get-retryable", method: "GET", status: 504, retriesAsRead: true },
    {
        name: "503-multipart-upload-slots-busy",
        method: "POST",
        status: 503,
        multipart: true,
        headers: { "retry-after": "5", "content-type": "application/json" },
        body: JSON.stringify({ code: "SERVICE_UNAVAILABLE" }),
    },
    {
        name: "503-multipart-other-retry-after",
        method: "POST",
        status: 503,
        multipart: true,
        headers: { "retry-after": "1", "content-type": "application/json" },
        body: JSON.stringify({ code: "SERVICE_UNAVAILABLE" }),
    },
]

function pad(value: string, width: number): string {
    return value.padEnd(width, " ")
}

async function runCase(entry: ClassifyCase): Promise<string[]> {
    const effects: string[] = []
    const progress: OperationProgress = { outcome: "unknown" }
    const controller = new AbortController()
    const context: ClassifyContext = {
        method: entry.method,
        retriesAsRead: entry.retriesAsRead ?? false,
        upload: entry.upload ?? false,
        multipart: entry.multipart ?? false,
        preparation: entry.preparation ?? false,
        hasFeatureFallback: entry.hasFeatureFallback ?? false,
        locksAfterChange: entry.locksAfterChange ?? false,
        progress,
        signal: controller.signal,
        cleanupDefects: [],
        now: () => fixedNow,
        pauseGlobal: (until) => effects.push(`pauseGlobal(${until - fixedNow})`),
        pauseClient: (until) => {
            effects.push(`pauseClient(${until - fixedNow})`)
            return until
        },
        responded: () => effects.push("responded"),
        pauseBucket: (until) => effects.push(`pauseBucket(${until - fixedNow})`),
        notFound: () => effects.push("notFound"),
    }
    const response = new Response(entry.body ?? null, {
        status: entry.status,
        ...(entry.headers === undefined ? {} : { headers: entry.headers }),
    })

    try {
        const result = await classifyResponse(response, context)
        if (result.kind === "retry") {
            return [
                entry.name,
                "retry",
                progress.outcome,
                String(entry.status),
                String(result.retry),
                "-",
                result.pause,
                String(result.global),
                "-",
                result.apiError?.code ?? "-",
                result.providerCode ?? "-",
                effects.join(",") || "-",
            ]
        }
        return [
            entry.name,
            result.kind,
            progress.outcome,
            String(entry.status),
            "-",
            "-",
            "-",
            "-",
            "-",
            "-",
            "-",
            effects.join(",") || "-",
        ]
    } catch (error) {
        if (!(error instanceof RestFailure)) throw error
        return [
            entry.name,
            `fail:${error.reason}`,
            error.outcome,
            String(error.status ?? "-"),
            String(error.retryAfterMs ?? "-"),
            String(error.retryableRead),
            "-",
            "-",
            String(error.uploadSlotsBusy),
            error.apiError?.code ?? "-",
            error.providerCode ?? "-",
            effects.join(",") || "-",
        ]
    }
}

async function renderMatrix(): Promise<string> {
    const headers = [
        "case",
        "result",
        "outcome",
        "status",
        "retryMs",
        "retryRead",
        "pause",
        "global",
        "slotsBusy",
        "apiCode",
        "providerCode",
        "effects",
    ] as const
    const rows: string[][] = []
    for (const entry of cases) rows.push(await runCase(entry))
    const widths = headers.map((header, column) => Math.max(header.length, ...rows.map((row) => row[column]!.length)))
    const format = (cells: readonly string[]) =>
        cells.map((cell, column) => (column === cells.length - 1 ? cell : pad(cell, widths[column]!))).join(" | ")
    const divider = widths.map((width) => "-".repeat(width)).join("-+-")
    return [format(headers), divider, ...rows.map(format)].join("\n") + "\n"
}

test("REST response classification matrix matches snapshot", async () => {
    await expect(await renderMatrix()).toMatchFileSnapshot("./rest-classify-matrix.snapshot.txt")
})

test("parseRetryAfterHeader parses strict seconds and HTTP dates while rejecting empty and invalid strings", () => {
    const now = Date.UTC(2026, 0, 1, 12, 0, 0)
    expect(parseRetryAfterHeader(null, now)).toBeNull()
    expect(parseRetryAfterHeader("", now)).toBeNull()
    expect(parseRetryAfterHeader("   ", now)).toBeNull()
    expect(parseRetryAfterHeader("0", now)).toBe(0)
    expect(parseRetryAfterHeader(" 0 ", now)).toBe(0)
    expect(parseRetryAfterHeader("0.0", now)).toBe(0)
    expect(parseRetryAfterHeader("2", now)).toBe(2_000)
    expect(parseRetryAfterHeader(" 2.5 ", now)).toBe(2_500)
    expect(parseRetryAfterHeader("0.0001", now)).toBe(1)
    expect(parseRetryAfterHeader(new Date(now + 5_000).toUTCString(), now)).toBe(5_000)
    expect(parseRetryAfterHeader(new Date(now - 5_000).toUTCString(), now)).toBe(0)
    expect(parseRetryAfterHeader("Thursday, 01-Jan-26 12:00:03 GMT", now)).toBe(3_000)
    expect(parseRetryAfterHeader("Thu Jan  1 12:00:04 2026", now)).toBe(4_000)
    for (const invalid of [
        "-5",
        "+5",
        "1e2",
        "0x10",
        "NaN",
        "Infinity",
        "abc 1",
        "not-a-date",
        "Thu, 99 Jan 2026 12:00:01 GMT",
        "9".repeat(400),
    ])
        expect(parseRetryAfterHeader(invalid, now), invalid).toBeNull()
})

test("classifyResponse applies strict Retry-After parsing across 429, signed uploads and rejections", async () => {
    const now = Date.UTC(2026, 0, 1, 12, 0, 0)
    vi.spyOn(Date, "now").mockReturnValue(now)
    const makeContext = (upload = false): { context: ClassifyContext; effects: string[] } => {
        const effects: string[] = []
        return {
            effects,
            context: {
                method: upload ? "PUT" : "POST",
                retriesAsRead: false,
                upload,
                multipart: false,
                preparation: false,
                hasFeatureFallback: false,
                locksAfterChange: false,
                progress: { outcome: "unknown" },
                signal: new AbortController().signal,
                cleanupDefects: [],
                now: () => fixedNow,
                pauseGlobal: (until) => effects.push(`pauseGlobal(${until - fixedNow})`),
                pauseClient: (until) => {
                    effects.push(`pauseClient(${until - fixedNow})`)
                    return until
                },
                responded: () => effects.push("responded"),
                pauseBucket: (until) => effects.push(`pauseBucket(${until - fixedNow})`),
                notFound: () => effects.push("notFound"),
            },
        }
    }

    for (const header of ["", "   ", "0", "-5", "not-a-date", new Date(now - 1_000).toUTCString()]) {
        const { context, effects } = makeContext()
        await expect(
            classifyResponse(
                new Response(null, { status: 429, headers: { "x-ratelimit-global": "true", "retry-after": header } }),
                context,
            ),
        ).rejects.toMatchObject({ reason: "rateLimit", status: 429, retryAfterMs: null })
        expect(effects).toEqual([])
    }

    // Empty header must not block a valid body retry_after or pre-pause global for 0 ms
    {
        const { context, effects } = makeContext()
        const classified = await classifyResponse(
            Response.json(
                { global: true, retry_after: 1.5 },
                { status: 429, headers: { "x-ratelimit-global": "true", "retry-after": "   " } },
            ),
            context,
        )
        expect(classified).toMatchObject({ kind: "retry", retry: 1_500, global: true, pause: "client" })
        expect(effects).toEqual(["pauseGlobal(1500)", "responded"])
    }

    // Future HTTP-date on 429 retries for the exact computed wait
    {
        const { context, effects } = makeContext()
        const classified = await classifyResponse(
            new Response(null, {
                status: 429,
                headers: { "x-ratelimit-bucket": "bucket-1", "retry-after": new Date(now + 4_000).toUTCString() },
            }),
            context,
        )
        expect(classified).toMatchObject({ kind: "retry", retry: 4_000, global: false, pause: "bucket" })
        expect(effects).toEqual(["pauseBucket(4000)", "responded"])
    }

    const expectedByHeader: readonly [string, number | null][] = [
        ["", null],
        ["   ", null],
        ["0", 0],
        ["2.5", 2_500],
        [new Date(now + 6_000).toUTCString(), 6_000],
        [new Date(now - 2_000).toUTCString(), 0],
        ["-5", null],
        ["not-a-date", null],
    ]
    for (const [header, expected] of expectedByHeader) {
        for (const [status, upload] of [
            [429, true],
            [503, false],
        ] as const) {
            const { context } = makeContext(upload)
            await expect(
                classifyResponse(new Response(null, { status, headers: { "retry-after": header } }), context),
            ).rejects.toMatchObject({
                reason: upload ? "rateLimit" : "rejected",
                status,
                retryAfterMs: expected,
            })
        }
    }
})
