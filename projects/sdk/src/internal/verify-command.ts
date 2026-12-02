/**
 * Runs `fluxerly verify [--dir <folder>] [--instance <url>] [--timeout <duration>] [--json]`: An opt-in read-only check
 * that validates FLUXER_BOT_TOKEN (from the environment or `<dir>/.env`) against Fluxer via GET /users/@me and
 * GET /gateway/bot. Never invoked by offline commands such as doctor or init, stops immediately on HTTP 429 without
 * retrying, and never prints tokens or raw headers
 */

import { statSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"
import { isHelpFlag, readOptionValue, splitOption } from "./cli-args.js"
import { createCliErrorWriter, createCliTheme, type CliStreamLike } from "./cli-theme.js"
import { readDotEnvToken } from "./doctor-command.js"
import { maskedMessage, maskText } from "./masking.js"

/** Fetch-shaped HTTP transport injected by offline tests or backed by the SDK HTTP transport */
export type VerifyFetch = (url: string, init: RequestInit) => Promise<Response>

/** Injectable streams, paths, environment values and HTTP transport for `runVerifyCommand` */
export interface VerifyEnvironment {
    readonly project?: string
    readonly packageRoot?: string
    readonly output?: NodeJS.WritableStream & CliStreamLike
    readonly errorOutput?: NodeJS.WritableStream & CliStreamLike
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly platform?: NodeJS.Platform
    readonly fetchImpl?: VerifyFetch
}

export type VerifyFailureKind = "config" | "auth" | "rate_limit" | "network" | "timeout" | "protocol" | "http"

export interface VerifyUserInfo {
    readonly id: string
    readonly username: string
    readonly discriminator: string | null
    readonly bot: boolean | null
}

export interface VerifySessionStartLimit {
    readonly total: number
    readonly remaining: number
    readonly resetAfterMs: number
    readonly maxConcurrency: number
}

export interface VerifyGatewayInfo {
    readonly url: string
    readonly shards: number
    readonly sessionStartLimit: VerifySessionStartLimit | null
}

export interface VerifyStepResult {
    readonly step: "token" | "discovery" | "user" | "gateway"
    readonly ok: boolean
    readonly status: number | null
    readonly message: string
}

export interface VerifyJsonReport {
    readonly schemaVersion: 1
    readonly ok: boolean
    readonly instance: string
    readonly apiBase: string | null
    readonly tokenSource: "env" | ".env" | null
    readonly failureKind: VerifyFailureKind | null
    readonly status: number | null
    readonly retryAfterMs: number | null
    readonly message: string
    readonly user: VerifyUserInfo | null
    readonly gateway: VerifyGatewayInfo | null
    readonly steps: readonly VerifyStepResult[]
}

const defaultInstanceOrigin = "https://fluxer.com"
const defaultApiBase = "https://fluxer.com/api/v1"
const discoveryPath = "/.well-known/fluxer"
const maxDiscoveryRedirects = 3
const maxBodyBytes = 262_144
const defaultVerifyTimeoutMs = 10_000
const minVerifyTimeoutMs = 1
const maxVerifyTimeoutMs = 120_000

const retryAfterSecondsPattern = /^\d+(?:\.\d+)?$/
const imfFixdatePattern =
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} (?:GMT|UTC)$/
const rfc850DatePattern =
    /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} (?:GMT|UTC)$/
const asctimeDatePattern =
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isNonNegativeInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function parseVerifyTimeout(raw: string): number | undefined {
    const trimmed = raw.trim()
    const match = /^(\d+(?:\.\d+)?)(ms|s)?$/i.exec(trimmed)
    if (!match) return undefined
    const amount = Number(match[1])
    if (!Number.isFinite(amount) || amount <= 0) return undefined
    const unit = (match[2] ?? "ms").toLowerCase()
    const ms = Math.round(amount * (unit === "s" ? 1_000 : 1))
    if (!Number.isSafeInteger(ms) || ms < minVerifyTimeoutMs || ms > maxVerifyTimeoutMs) return undefined
    return ms
}

interface ParsedVerifyArguments {
    readonly dir?: string
    readonly instance?: string
    readonly timeoutMs: number
    readonly asJson: boolean
}

function parseVerifyArguments(args: readonly string[]): ParsedVerifyArguments | "help" | { readonly error: string } {
    let dir: string | undefined
    let instance: string | undefined
    let timeoutMs: number | undefined
    let asJson = false

    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index] ?? ""
        if (isHelpFlag(arg)) return "help"
        const { flag, inlineValue } = splitOption(arg)
        if (flag === "--json") {
            if (inlineValue !== undefined) return { error: "The --json option does not take a value" }
            if (asJson) return { error: "The --json option was passed more than once" }
            asJson = true
        } else if (flag === "--dir") {
            if (dir !== undefined) return { error: "The --dir option was passed more than once" }
            const { value, nextIndex } = readOptionValue(args, index, inlineValue)
            if (value === undefined || value.trim() === "" || value.startsWith("-"))
                return { error: "The --dir option requires a folder path" }
            dir = value
            index = nextIndex
        } else if (flag === "--instance") {
            if (instance !== undefined) return { error: "The --instance option was passed more than once" }
            const { value, nextIndex } = readOptionValue(args, index, inlineValue)
            if (value === undefined || value.trim() === "" || value.startsWith("-"))
                return { error: "The --instance option requires an http or https origin URL" }
            instance = value
            index = nextIndex
        } else if (flag === "--timeout") {
            if (timeoutMs !== undefined) return { error: "The --timeout option was passed more than once" }
            const { value, nextIndex } = readOptionValue(args, index, inlineValue)
            if (value === undefined || value.trim() === "")
                return { error: "The --timeout option requires a positive duration in milliseconds (1 to 120000)" }
            const parsedTimeout = parseVerifyTimeout(value)
            if (parsedTimeout === undefined)
                return {
                    error: `Invalid --timeout value "${value}". Pass a duration between ${minVerifyTimeoutMs} and ${maxVerifyTimeoutMs} milliseconds`,
                }
            timeoutMs = parsedTimeout
            index = nextIndex
        } else {
            return { error: `Unknown argument "${arg}" for verify` }
        }
    }

    return {
        ...(dir === undefined ? {} : { dir }),
        ...(instance === undefined ? {} : { instance }),
        timeoutMs: timeoutMs ?? defaultVerifyTimeoutMs,
        asJson,
    }
}

function validateTargetDirectory(targetProject: string): string | undefined {
    let stats
    try {
        stats = statSync(targetProject)
    } catch {
        // allow-silent: Missing or inaccessible --dir target is returned as a structured error message
        return `Project folder "${targetProject}" was not found`
    }
    if (!stats.isDirectory()) return `Project path "${targetProject}" is not a directory`
    return undefined
}

function isIgnorableUrlSpace(code: number): boolean {
    return code <= 0x20 || code === 0x7f
}

/** Consume one or more slash separators, skipping ASCII whitespace and control characters around and between them */
function consumeSlashRun(value: string, start: number): number {
    let cursor = start
    while (cursor < value.length && isIgnorableUrlSpace(value.charCodeAt(cursor))) cursor += 1
    let lastSlash = -1
    while (cursor < value.length) {
        const ch = value[cursor]
        if (ch === "/" || ch === "\\") {
            lastSlash = cursor
            cursor += 1
        } else if (isIgnorableUrlSpace(value.charCodeAt(cursor))) {
            cursor += 1
        } else {
            break
        }
    }
    return lastSlash === -1 ? -1 : lastSlash + 1
}

function redactAuthorityUserinfo(value: string): string {
    let pos = 0
    while (pos < value.length && isIgnorableUrlSpace(value.charCodeAt(pos))) pos += 1
    let authorityStart = pos
    // Detect an optional scheme prefix followed by `:` and one or more slashes (allowing whitespace/control chars)
    let colonIndex = -1
    for (let cursor = pos; cursor < value.length; cursor += 1) {
        const ch = value[cursor]
        if (ch === ":") {
            colonIndex = cursor
            break
        }
        if (ch === "/" || ch === "\\" || ch === "?" || ch === "#" || ch === "@") break
    }
    if (colonIndex > pos) {
        const afterSlashes = consumeSlashRun(value, colonIndex + 1)
        if (afterSlashes !== -1) authorityStart = afterSlashes
    }
    if (authorityStart === pos) {
        const afterSlashes = consumeSlashRun(value, pos)
        if (afterSlashes !== -1) authorityStart = afterSlashes
    }
    let authorityEnd = authorityStart
    while (authorityEnd < value.length) {
        const ch = value[authorityEnd]
        if (ch === "/" || ch === "?" || ch === "#") break
        authorityEnd += 1
    }
    const authority = value.slice(authorityStart, authorityEnd)
    const lastAt = authority.lastIndexOf("@")
    const redactedHead =
        lastAt === -1
            ? value.slice(0, authorityEnd)
            : `${value.slice(0, authorityStart)}[redacted]@${authority.slice(lastAt + 1)}`
    const tail = value.slice(authorityEnd).replace(/(:[\t\r\n]*[\\/][\t\r\n]*[\\/])([^/?#]*)@/g, "$1[redacted]@")
    return `${redactedHead}${tail}`
}

function sanitizeRejectedInstance(raw: string): string {
    const preRedacted = redactAuthorityUserinfo(raw.trim())
    try {
        const url = new URL(preRedacted)
        if ((url.username !== "" && url.username !== "%5Bredacted%5D") || url.password !== "") {
            url.username = ""
            url.password = ""
            return maskText(url.href)
        }
    } catch {
        // allow-silent: Fall back to maskText output for unparsable URLs
    }
    return maskText(preRedacted)
}

function parseInstanceOrigin(
    raw: string,
): { readonly origin: string; readonly allowInsecure: boolean } | { readonly error: string } {
    const trimmed = raw.trim()
    try {
        const url = new URL(trimmed)
        if (
            (url.protocol !== "https:" && url.protocol !== "http:") ||
            url.username !== "" ||
            url.password !== "" ||
            url.search !== "" ||
            url.hash !== "" ||
            url.pathname !== "/"
        ) {
            return {
                error: "Invalid --instance URL. Pass an http or https origin URL without a path, query or credentials",
            }
        }
        return { origin: url.origin, allowInsecure: url.protocol === "http:" }
    } catch {
        // allow-silent: Malformed --instance input is returned as a structured error message
        return {
            error: "Invalid --instance URL. Pass an http or https origin URL without a path, query or credentials",
        }
    }
}

type TokenResolution =
    | { readonly ok: true; readonly token: string; readonly source: "env" | ".env" }
    | { readonly ok: false; readonly message: string; readonly hint: string }

function hasControlCharacters(value: string): boolean {
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index)
        if (code <= 0x1f || code === 0x7f) return true
    }
    return false
}

function resolveBotToken(targetProject: string, env: Readonly<Record<string, string | undefined>>): TokenResolution {
    const shellRaw = env.FLUXER_BOT_TOKEN?.trim()
    if (shellRaw && shellRaw.length > 0) {
        if (/^(?:bot|bearer)\s+/i.test(shellRaw))
            return {
                ok: false,
                message: 'FLUXER_BOT_TOKEN in the environment starts with a "Bot " or "Bearer " prefix',
                hint: "Store only the raw bot token in FLUXER_BOT_TOKEN without a Bot or Bearer prefix",
            }
        if (hasControlCharacters(shellRaw))
            return {
                ok: false,
                message: "FLUXER_BOT_TOKEN in the environment contains invalid control characters",
                hint: "Remove line breaks or control characters from FLUXER_BOT_TOKEN",
            }
        return { ok: true, token: shellRaw, source: "env" }
    }

    const dotEnv = readDotEnvToken(targetProject)
    if (dotEnv.state === "set") {
        if (hasControlCharacters(dotEnv.value))
            return {
                ok: false,
                message: "FLUXER_BOT_TOKEN in .env contains invalid control characters",
                hint: "Remove line breaks or control characters from FLUXER_BOT_TOKEN in .env",
            }
        return { ok: true, token: dotEnv.value, source: ".env" }
    }
    if (dotEnv.state === "scheme")
        return {
            ok: false,
            message: 'FLUXER_BOT_TOKEN in .env starts with a "Bot " or "Bearer " prefix',
            hint: "Store only the raw bot token in .env without a Bot or Bearer prefix",
        }
    if (dotEnv.state === "unreadable")
        return {
            ok: false,
            message: "The .env file could not be read",
            hint: "Check permissions on .env or set FLUXER_BOT_TOKEN in the environment",
        }
    if (dotEnv.state === "empty")
        return {
            ok: false,
            message: "FLUXER_BOT_TOKEN is empty in .env",
            hint: "Set FLUXER_BOT_TOKEN in .env or export FLUXER_BOT_TOKEN in the environment",
        }
    return {
        ok: false,
        message: "FLUXER_BOT_TOKEN is not set in the environment or .env",
        hint: "Set FLUXER_BOT_TOKEN in .env or export FLUXER_BOT_TOKEN before running fluxerly verify",
    }
}

function parseRetryAfterHeader(header: string | null, now = Date.now()): number | null {
    const value = header?.trim()
    if (!value) return null
    if (retryAfterSecondsPattern.test(value)) {
        const delay = Number(value) * 1_000
        return Number.isFinite(delay) ? Math.ceil(delay) : null
    }
    if (imfFixdatePattern.test(value) || rfc850DatePattern.test(value)) {
        const timestamp = Date.parse(value)
        return Number.isFinite(timestamp) ? Math.max(0, Math.ceil(timestamp - now)) : null
    }
    if (asctimeDatePattern.test(value)) {
        const timestamp = Date.parse(`${value} GMT`)
        return Number.isFinite(timestamp) ? Math.max(0, Math.ceil(timestamp - now)) : null
    }
    return null
}

function extractRetryAfterMs(response: Response, body: unknown): number | null {
    let delay = parseRetryAfterHeader(response.headers.get("retry-after"))
    if (isRecord(body) && typeof body.retry_after === "number" && Number.isFinite(body.retry_after)) {
        const bodyMs = Math.ceil(Math.max(0, body.retry_after) * 1_000)
        delay = delay === null ? bodyMs : Math.max(delay, bodyMs)
    }
    return delay
}

function formatRetryAfter(retryAfterMs: number): string {
    if (retryAfterMs < 1_000) return `${retryAfterMs}ms`
    const seconds = Math.ceil(retryAfterMs / 1_000)
    return `${seconds}s`
}

async function cancelBody(response: Response): Promise<void> {
    if (response.bodyUsed) return
    try {
        await response.body?.cancel()
    } catch {
        // allow-silent: Best-effort body cleanup after an already classified response
    }
}

async function readBoundedJsonBody(
    response: Response,
    signal: AbortSignal,
): Promise<
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly reason: "tooLarge" | "invalid" | "timeout" }
> {
    if (signal.aborted) {
        await cancelBody(response)
        return { ok: false, reason: "timeout" }
    }
    const body = response.body
    if (!body) {
        try {
            const text = await response.text()
            if (signal.aborted) return { ok: false, reason: "timeout" }
            if (Buffer.byteLength(text, "utf8") > maxBodyBytes) return { ok: false, reason: "tooLarge" }
            return { ok: true, value: JSON.parse(text) as unknown }
        } catch {
            // allow-silent: Malformed or aborted response body is returned as a structured failure
            return { ok: false, reason: signal.aborted ? "timeout" : "invalid" }
        }
    }
    const reader = body.getReader()
    const onAbort = () => {
        void reader.cancel().catch(() => {
            // allow-silent: Best-effort cancellation when the verify timeout fires mid-stream
        })
    }
    signal.addEventListener("abort", onAbort, { once: true })
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
        for (;;) {
            if (signal.aborted) return { ok: false, reason: "timeout" }
            const chunk = await reader.read()
            if (signal.aborted) return { ok: false, reason: "timeout" }
            if (chunk.done) break
            totalBytes += chunk.value.byteLength
            if (totalBytes > maxBodyBytes) return { ok: false, reason: "tooLarge" }
            chunks.push(chunk.value)
        }
    } catch {
        // allow-silent: Stream read failure is reported by the caller as a timeout or invalid response
        return { ok: false, reason: signal.aborted ? "timeout" : "invalid" }
    } finally {
        signal.removeEventListener("abort", onAbort)
        try {
            await reader.cancel()
        } catch {
            // allow-silent: Best-effort stream reader cleanup
        }
        reader.releaseLock()
    }
    const text = Buffer.concat(chunks).toString("utf8")
    try {
        return { ok: true, value: JSON.parse(text) as unknown }
    } catch {
        // allow-silent: Non-JSON response body is returned as an invalid-body result
        return { ok: false, reason: "invalid" }
    }
}

function validateEndpointUrl(value: unknown, protocol: "http" | "ws", allowInsecure: boolean): string | undefined {
    if (typeof value !== "string" || value.length === 0) return undefined
    try {
        const parsed = new URL(value)
        const secure = protocol === "http" ? "https:" : "wss:"
        const insecure = protocol === "http" ? "http:" : "ws:"
        if (
            (parsed.protocol !== secure && !(allowInsecure && parsed.protocol === insecure)) ||
            parsed.username !== "" ||
            parsed.password !== "" ||
            parsed.search !== "" ||
            parsed.hash !== ""
        )
            return undefined
        return parsed.href.endsWith("/") ? parsed.href.slice(0, -1) : parsed.href
    } catch {
        // allow-silent: Unparsable advertised endpoint URL fails discovery or gateway validation
        return undefined
    }
}

function validateDiscoveryRedirect(location: string, previous: string, allowInsecure: boolean): string | undefined {
    try {
        const next = new URL(location, previous)
        if (
            next.pathname !== discoveryPath ||
            next.username !== "" ||
            next.password !== "" ||
            next.search !== "" ||
            next.hash !== "" ||
            (next.protocol !== "https:" && !(allowInsecure && next.protocol === "http:"))
        )
            return undefined
        return next.href
    } catch {
        // allow-silent: Unparsable redirect Location header is rejected by discovery validation
        return undefined
    }
}

function maskedProviderDetail(body: unknown, secrets: readonly string[]): string | undefined {
    if (!isRecord(body) || typeof body.message !== "string") return undefined
    const cleaned = maskText(body.message.trim(), secrets)
    return cleaned.length > 0 ? cleaned : undefined
}

interface HttpFailure {
    readonly ok: false
    readonly failureKind: VerifyFailureKind
    readonly status: number | null
    readonly retryAfterMs: number | null
    readonly message: string
    readonly hint: string
}

function timeoutFailure(label: string, timeoutMs: number): HttpFailure {
    return {
        ok: false,
        failureKind: "timeout",
        status: null,
        retryAfterMs: null,
        message: `Request timed out after ${timeoutMs}ms during ${label}`,
        hint: "Increase --timeout or check network connectivity to Fluxer",
    }
}

async function fetchJsonStep(options: {
    readonly http: VerifyFetch
    readonly url: string
    readonly label: string
    readonly headers: Readonly<Record<string, string>>
    readonly signal: AbortSignal
    readonly timeoutMs: number
    readonly secrets: readonly string[]
}): Promise<{ readonly ok: true; readonly response: Response } | HttpFailure> {
    const { http, url, label, headers, signal, timeoutMs, secrets } = options
    try {
        const response = await http(url, { method: "GET", headers, redirect: "manual", signal })
        return { ok: true, response }
    } catch (error) {
        if (signal.aborted) return timeoutFailure(label, timeoutMs)
        const detail = maskedMessage(error, secrets)
        return {
            ok: false,
            failureKind: "network",
            status: null,
            retryAfterMs: null,
            message: detail
                ? `Network request failed during ${label} (${detail})`
                : `Network request failed during ${label}`,
            hint: "Check DNS, TLS and network connectivity to the Fluxer instance",
        }
    }
}

async function discoverCustomApiBase(options: {
    readonly http: VerifyFetch
    readonly origin: string
    readonly allowInsecure: boolean
    readonly signal: AbortSignal
    readonly timeoutMs: number
    readonly secrets: readonly string[]
}): Promise<{ readonly ok: true; readonly apiBase: string; readonly status: number } | HttpFailure> {
    const { http, origin, allowInsecure, signal, timeoutMs, secrets } = options
    let currentUrl = `${origin}${discoveryPath}`
    for (let redirects = 0; redirects <= maxDiscoveryRedirects; redirects += 1) {
        const fetched = await fetchJsonStep({
            http,
            url: currentUrl,
            label: "instance discovery",
            headers: { Accept: "application/json" },
            signal,
            timeoutMs,
            secrets,
        })
        if (!fetched.ok) return fetched
        const { response } = fetched
        if ([301, 302, 303, 307, 308].includes(response.status)) {
            const location = response.headers.get("location")
            await cancelBody(response)
            if (redirects >= maxDiscoveryRedirects)
                return {
                    ok: false,
                    failureKind: "protocol",
                    status: response.status,
                    retryAfterMs: null,
                    message: `Instance discovery exceeded ${maxDiscoveryRedirects} redirects`,
                    hint: "Pass the canonical Fluxer instance origin to --instance",
                }
            const next = location === null ? undefined : validateDiscoveryRedirect(location, currentUrl, allowInsecure)
            if (!next)
                return {
                    ok: false,
                    failureKind: "protocol",
                    status: response.status,
                    retryAfterMs: null,
                    message: "Instance discovery redirected to an invalid or disallowed location",
                    hint: "Check the --instance origin URL and HTTPS configuration",
                }
            currentUrl = next
            continue
        }
        if (response.status === 429) {
            const parsedBody = await readBoundedJsonBody(response, signal)
            const retryAfterMs = extractRetryAfterMs(response, parsedBody.ok ? parsedBody.value : undefined)
            const waitText = retryAfterMs === null ? undefined : formatRetryAfter(retryAfterMs)
            return {
                ok: false,
                failureKind: "rate_limit",
                status: 429,
                retryAfterMs,
                message:
                    waitText === undefined
                        ? "Rate limited during instance discovery (HTTP 429). No Retry-After header was returned"
                        : `Rate limited during instance discovery (HTTP 429). Retry-After: ${waitText}`,
                hint:
                    waitText === undefined
                        ? "Wait before running fluxerly verify again"
                        : `Wait at least ${waitText} before running fluxerly verify again`,
            }
        }
        if (!response.ok) {
            await cancelBody(response)
            return {
                ok: false,
                failureKind: "http",
                status: response.status,
                retryAfterMs: null,
                message: `Instance discovery failed with HTTP ${response.status}`,
                hint: "Verify that the --instance origin serves /.well-known/fluxer",
            }
        }
        const parsedBody = await readBoundedJsonBody(response, signal)
        if (!parsedBody.ok && parsedBody.reason === "timeout") return timeoutFailure("instance discovery", timeoutMs)
        if (!parsedBody.ok || !isRecord(parsedBody.value) || !isRecord(parsedBody.value.endpoints))
            return {
                ok: false,
                failureKind: "protocol",
                status: response.status,
                retryAfterMs: null,
                message: "Instance discovery returned an invalid JSON document",
                hint: "Verify that --instance points to a Fluxer instance serving /.well-known/fluxer",
            }
        const apiPublic = validateEndpointUrl(parsedBody.value.endpoints.api_public, "http", allowInsecure)
        if (!apiPublic)
            return {
                ok: false,
                failureKind: "protocol",
                status: response.status,
                retryAfterMs: null,
                message: "Instance discovery did not advertise a valid endpoints.api_public URL",
                hint: "Verify the instance's /.well-known/fluxer endpoints configuration",
            }
        return { ok: true, apiBase: `${apiPublic}/v1`, status: response.status }
    }
    return {
        ok: false,
        failureKind: "protocol",
        status: null,
        retryAfterMs: null,
        message: `Instance discovery exceeded ${maxDiscoveryRedirects} redirects`,
        hint: "Pass the canonical Fluxer instance origin to --instance",
    }
}

async function fetchAuthenticatedEndpoint(options: {
    readonly http: VerifyFetch
    readonly apiBase: string
    readonly path: "/users/@me" | "/gateway/bot"
    readonly token: string
    readonly signal: AbortSignal
    readonly timeoutMs: number
}): Promise<{ readonly ok: true; readonly status: number; readonly body: unknown } | HttpFailure> {
    const { http, apiBase, path, token, signal, timeoutMs } = options
    const secrets = [token]
    const fetched = await fetchJsonStep({
        http,
        url: `${apiBase}${path}`,
        label: `GET ${path}`,
        headers: {
            Accept: "application/json",
            Authorization: `Bot ${token}`,
        },
        signal,
        timeoutMs,
        secrets,
    })
    if (!fetched.ok) return fetched
    const { response } = fetched

    if (response.status >= 300 && response.status < 400) {
        await cancelBody(response)
        return {
            ok: false,
            failureKind: "protocol",
            status: response.status,
            retryAfterMs: null,
            message: `Unexpected redirect (HTTP ${response.status}) on GET ${path}. Credentialed redirects are not followed`,
            hint: "Check the configured --instance origin and API endpoint",
        }
    }
    if (response.status === 429) {
        const parsedBody = await readBoundedJsonBody(response, signal)
        const retryAfterMs = extractRetryAfterMs(response, parsedBody.ok ? parsedBody.value : undefined)
        const waitText = retryAfterMs === null ? undefined : formatRetryAfter(retryAfterMs)
        return {
            ok: false,
            failureKind: "rate_limit",
            status: 429,
            retryAfterMs,
            message:
                waitText === undefined
                    ? `Rate limited on GET ${path} (HTTP 429). No Retry-After header was returned`
                    : `Rate limited on GET ${path} (HTTP 429). Retry-After: ${waitText}`,
            hint:
                waitText === undefined
                    ? "Wait before running fluxerly verify again"
                    : `Wait at least ${waitText} before running fluxerly verify again`,
        }
    }
    if (response.status === 401 || response.status === 403) {
        const parsedBody = await readBoundedJsonBody(response, signal)
        const detail = parsedBody.ok ? maskedProviderDetail(parsedBody.value, secrets) : undefined
        const suffix = detail ? ` (${detail})` : ""
        return {
            ok: false,
            failureKind: "auth",
            status: response.status,
            retryAfterMs: null,
            message:
                response.status === 401
                    ? `Authentication failed on GET ${path} (HTTP 401)${suffix}`
                    : `Access denied on GET ${path} (HTTP 403)${suffix}`,
            hint:
                response.status === 401
                    ? "Check FLUXER_BOT_TOKEN and confirm the bot token has not been regenerated or revoked"
                    : "Verify the bot account is permitted to access this endpoint",
        }
    }
    if (!response.ok) {
        const parsedBody = await readBoundedJsonBody(response, signal)
        const detail = parsedBody.ok ? maskedProviderDetail(parsedBody.value, secrets) : undefined
        const suffix = detail ? ` (${detail})` : ""
        return {
            ok: false,
            failureKind: "http",
            status: response.status,
            retryAfterMs: null,
            message: `Fluxer returned HTTP ${response.status} on GET ${path}${suffix}`,
            hint: "Check instance health and try again later",
        }
    }
    const parsedBody = await readBoundedJsonBody(response, signal)
    if (!parsedBody.ok) {
        if (parsedBody.reason === "timeout") return timeoutFailure(`GET ${path}`, timeoutMs)
        return {
            ok: false,
            failureKind: "protocol",
            status: response.status,
            retryAfterMs: null,
            message: `GET ${path} returned an unreadable or oversized JSON body`,
            hint: "Verify that --instance points to a compatible Fluxer API server",
        }
    }
    return { ok: true, status: response.status, body: parsedBody.value }
}

function decodeVerifyUser(body: unknown): VerifyUserInfo | { readonly error: string } {
    if (!isRecord(body) || typeof body.id !== "string" || body.id.length === 0 || typeof body.username !== "string")
        return { error: "GET /users/@me response is missing required bot user fields" }
    if (body.bot === false) return { error: "FLUXER_BOT_TOKEN belongs to a non-bot user account (bot is false)" }
    const discriminator =
        typeof body.discriminator === "string" && body.discriminator.length > 0 && body.discriminator !== "0"
            ? body.discriminator
            : null
    const bot = typeof body.bot === "boolean" ? body.bot : null
    return { id: body.id, username: body.username, discriminator, bot }
}

function decodeVerifyGateway(body: unknown, allowInsecure: boolean): VerifyGatewayInfo | { readonly error: string } {
    if (!isRecord(body)) return { error: "GET /gateway/bot response is not a JSON object" }
    const url = validateEndpointUrl(body.url, "ws", allowInsecure)
    if (!url) return { error: "GET /gateway/bot response is missing a valid WebSocket gateway URL" }
    if (typeof body.shards !== "number" || !Number.isSafeInteger(body.shards) || body.shards < 1)
        return { error: "GET /gateway/bot response is missing a valid shard count" }
    let sessionStartLimit: VerifySessionStartLimit | null = null
    if (body.session_start_limit !== undefined) {
        const limit = body.session_start_limit
        if (
            !isRecord(limit) ||
            !isNonNegativeInteger(limit.total) ||
            !isNonNegativeInteger(limit.remaining) ||
            !isNonNegativeInteger(limit.reset_after) ||
            !isNonNegativeInteger(limit.max_concurrency) ||
            limit.max_concurrency < 1
        )
            return { error: "GET /gateway/bot response contains a malformed session_start_limit object" }
        sessionStartLimit = {
            total: limit.total,
            remaining: limit.remaining,
            resetAfterMs: limit.reset_after,
            maxConcurrency: limit.max_concurrency,
        }
    }
    return { url, shards: body.shards, sessionStartLimit }
}

function formatBotLabel(user: VerifyUserInfo): string {
    return user.discriminator === null
        ? `${user.username} (${user.id})`
        : `${user.username}#${user.discriminator} (${user.id})`
}

function formatGatewaySummary(gateway: VerifyGatewayInfo): string {
    const shardWord = gateway.shards === 1 ? "shard" : "shards"
    const sessions =
        gateway.sessionStartLimit === null
            ? ""
            : `, ${gateway.sessionStartLimit.remaining}/${gateway.sessionStartLimit.total} sessions remaining`
    return `Gateway ready at ${gateway.url} (${gateway.shards} ${shardWord}${sessions})`
}

function writeSuccessOutput(
    output: NodeJS.WritableStream & CliStreamLike,
    report: VerifyJsonReport,
    options: { readonly env?: Readonly<Record<string, string | undefined>>; readonly platform?: NodeJS.Platform },
): void {
    const theme = createCliTheme(output, options)
    if (theme.capabilities.color === "none") {
        for (const step of report.steps) output.write(`[OK  ] (${step.step}) ${step.message}\n`)
        return
    }
    const banner = theme.renderBanner({
        subtitle: "Read-only bot verification",
        detail: report.instance,
        hint: "Read-only check via GET /users/@me and GET /gateway/bot",
    })
    if (banner) output.write(`${banner}\n`)
    for (const step of report.steps) {
        output.write(
            `${theme.success(`${theme.symbols.pass} OK  `)}  ${theme.faint(step.step.padEnd(9))}  ${step.message}\n`,
        )
    }
}

async function resolveHttpTransport(custom: VerifyFetch | undefined): Promise<VerifyFetch> {
    if (custom !== undefined) return custom
    const { defaultHttpTransport } = await import("./transport/http.js")
    return defaultHttpTransport
}

/** Run `fluxerly verify [--dir <folder>] [--instance <url>] [--timeout <duration>] [--json]` */
export async function runVerifyCommand(
    argv: readonly string[],
    environment: VerifyEnvironment = {},
): Promise<0 | 1 | "usage" | "help"> {
    const project = environment.project ?? process.cwd()
    const output = environment.output ?? process.stdout
    const errorOutput = environment.errorOutput ?? process.stderr
    const env = environment.env ?? process.env
    const platform = environment.platform ?? process.platform
    const writeError = createCliErrorWriter(errorOutput, { env, platform })

    const parsed = parseVerifyArguments(argv)
    if (parsed === "help") return "help"
    if ("error" in parsed) {
        writeError(parsed.error)
        return "usage"
    }

    const targetProject =
        parsed.dir !== undefined ? (isAbsolute(parsed.dir) ? parsed.dir : resolve(project, parsed.dir)) : project
    if (parsed.dir !== undefined) {
        const dirError = validateTargetDirectory(targetProject)
        if (dirError !== undefined) {
            writeError(dirError)
            return 1
        }
    }

    const emitFailure = (report: VerifyJsonReport, hint?: string): 1 => {
        if (parsed.asJson) {
            output.write(`${JSON.stringify(report, null, 2)}\n`)
            return 1
        }
        writeError(report.message, hint)
        return 1
    }

    const steps: VerifyStepResult[] = []
    let instanceOrigin = defaultInstanceOrigin
    let allowInsecure = false
    if (parsed.instance !== undefined) {
        const validated = parseInstanceOrigin(parsed.instance)
        if ("error" in validated) {
            return emitFailure(
                {
                    schemaVersion: 1,
                    ok: false,
                    instance: sanitizeRejectedInstance(parsed.instance),
                    apiBase: null,
                    tokenSource: null,
                    failureKind: "config",
                    status: null,
                    retryAfterMs: null,
                    message: validated.error,
                    user: null,
                    gateway: null,
                    steps,
                },
                "Example: --instance https://chat.example.com",
            )
        }
        instanceOrigin = validated.origin
        allowInsecure = validated.allowInsecure
    }

    const tokenResult = resolveBotToken(targetProject, env)
    if (!tokenResult.ok) {
        steps.push({ step: "token", ok: false, status: null, message: tokenResult.message })
        return emitFailure(
            {
                schemaVersion: 1,
                ok: false,
                instance: instanceOrigin,
                apiBase: parsed.instance === undefined ? defaultApiBase : null,
                tokenSource: null,
                failureKind: "config",
                status: null,
                retryAfterMs: null,
                message: tokenResult.message,
                user: null,
                gateway: null,
                steps,
            },
            tokenResult.hint,
        )
    }

    const { token, source: tokenSource } = tokenResult
    steps.push({
        step: "token",
        ok: true,
        status: null,
        message:
            tokenSource === "env" ? "FLUXER_BOT_TOKEN loaded from environment" : "FLUXER_BOT_TOKEN loaded from .env",
    })

    const http = await resolveHttpTransport(environment.fetchImpl)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), parsed.timeoutMs)
    timer.unref?.()

    try {
        let apiBase = defaultApiBase
        if (parsed.instance !== undefined) {
            const discovered = await discoverCustomApiBase({
                http,
                origin: instanceOrigin,
                allowInsecure,
                signal: controller.signal,
                timeoutMs: parsed.timeoutMs,
                secrets: [token],
            })
            if (!discovered.ok) {
                steps.push({ step: "discovery", ok: false, status: discovered.status, message: discovered.message })
                return emitFailure(
                    {
                        schemaVersion: 1,
                        ok: false,
                        instance: instanceOrigin,
                        apiBase: null,
                        tokenSource,
                        failureKind: discovered.failureKind,
                        status: discovered.status,
                        retryAfterMs: discovered.retryAfterMs,
                        message: discovered.message,
                        user: null,
                        gateway: null,
                        steps,
                    },
                    discovered.hint,
                )
            }
            apiBase = discovered.apiBase
            steps.push({
                step: "discovery",
                ok: true,
                status: discovered.status,
                message: `Discovered API base ${apiBase}`,
            })
        }

        const userResponse = await fetchAuthenticatedEndpoint({
            http,
            apiBase,
            path: "/users/@me",
            token,
            signal: controller.signal,
            timeoutMs: parsed.timeoutMs,
        })
        if (!userResponse.ok) {
            steps.push({ step: "user", ok: false, status: userResponse.status, message: userResponse.message })
            return emitFailure(
                {
                    schemaVersion: 1,
                    ok: false,
                    instance: instanceOrigin,
                    apiBase,
                    tokenSource,
                    failureKind: userResponse.failureKind,
                    status: userResponse.status,
                    retryAfterMs: userResponse.retryAfterMs,
                    message: userResponse.message,
                    user: null,
                    gateway: null,
                    steps,
                },
                userResponse.hint,
            )
        }

        const user = decodeVerifyUser(userResponse.body)
        if ("error" in user) {
            const failureKind: VerifyFailureKind = user.error.includes("non-bot") ? "auth" : "protocol"
            steps.push({ step: "user", ok: false, status: userResponse.status, message: user.error })
            return emitFailure(
                {
                    schemaVersion: 1,
                    ok: false,
                    instance: instanceOrigin,
                    apiBase,
                    tokenSource,
                    failureKind,
                    status: userResponse.status,
                    retryAfterMs: null,
                    message: user.error,
                    user: null,
                    gateway: null,
                    steps,
                },
                failureKind === "auth"
                    ? "Use a Fluxer bot token rather than a user account token"
                    : "Verify that --instance points to a compatible Fluxer API server",
            )
        }
        steps.push({
            step: "user",
            ok: true,
            status: userResponse.status,
            message: `Authenticated as ${formatBotLabel(user)}`,
        })

        const gatewayResponse = await fetchAuthenticatedEndpoint({
            http,
            apiBase,
            path: "/gateway/bot",
            token,
            signal: controller.signal,
            timeoutMs: parsed.timeoutMs,
        })
        if (!gatewayResponse.ok) {
            steps.push({
                step: "gateway",
                ok: false,
                status: gatewayResponse.status,
                message: gatewayResponse.message,
            })
            return emitFailure(
                {
                    schemaVersion: 1,
                    ok: false,
                    instance: instanceOrigin,
                    apiBase,
                    tokenSource,
                    failureKind: gatewayResponse.failureKind,
                    status: gatewayResponse.status,
                    retryAfterMs: gatewayResponse.retryAfterMs,
                    message: gatewayResponse.message,
                    user,
                    gateway: null,
                    steps,
                },
                gatewayResponse.hint,
            )
        }

        const gateway = decodeVerifyGateway(gatewayResponse.body, allowInsecure)
        if ("error" in gateway) {
            steps.push({ step: "gateway", ok: false, status: gatewayResponse.status, message: gateway.error })
            return emitFailure(
                {
                    schemaVersion: 1,
                    ok: false,
                    instance: instanceOrigin,
                    apiBase,
                    tokenSource,
                    failureKind: "protocol",
                    status: gatewayResponse.status,
                    retryAfterMs: null,
                    message: gateway.error,
                    user,
                    gateway: null,
                    steps,
                },
                "Verify that --instance points to a compatible Fluxer API server",
            )
        }
        steps.push({
            step: "gateway",
            ok: true,
            status: gatewayResponse.status,
            message: formatGatewaySummary(gateway),
        })

        const report: VerifyJsonReport = {
            schemaVersion: 1,
            ok: true,
            instance: instanceOrigin,
            apiBase,
            tokenSource,
            failureKind: null,
            status: gatewayResponse.status,
            retryAfterMs: null,
            message: `Verified bot ${formatBotLabel(user)}`,
            user,
            gateway,
            steps,
        }
        if (parsed.asJson) {
            output.write(`${JSON.stringify(report, null, 2)}\n`)
            return 0
        }
        writeSuccessOutput(output, report, { env, platform })
        return 0
    } finally {
        clearTimeout(timer)
    }
}
