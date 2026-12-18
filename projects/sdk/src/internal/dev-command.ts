/**
 * Runs `fluxerly dev [entry]`: Starts a zero-dependency local visual playground on 127.0.0.1 with hot reload,
 * persona switching, fault injection, simulated clock controls, live REST/Gateway/Logs inspection, 1-click node:test
 * export and a built-in REST cost profiler
 */
import { spawn } from "node:child_process"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { watch, type FSWatcher } from "node:fs"
import { basename, dirname, extname, resolve } from "node:path"
import { clearInterval, clearTimeout, setInterval, setTimeout } from "node:timers"
import { describeError } from "#sdk/error-tools"
import type { LogRecord } from "#sdk/logging"
import { isHelpFlag, readOptionValue, splitOption } from "./cli-args.js"
import { createCliErrorWriter, createCliTheme, type CliStreamLike, type CliTheme } from "./cli-theme.js"
import { maskDetails, maskPayload, maskText } from "./masking.js"
import {
    bootSessionBot,
    createBotReloader,
    detectMode,
    formatDurationMs,
    formatLogDetails,
    loadBotModule,
    maxClockJumpMs,
    parseDurationMs,
    parseFaultSpec,
    parseModeOption,
    resolveEntryFile,
    waitForDisconnectRecovery,
    buildFaultResponse,
    type SimulateBotAdapter,
    type SimulateModeOption,
} from "./simulate-command.js"
import {
    generateSimulateTest,
    inferSimulateExportSyntax,
    relativeBotImportPath,
    recordedRequests,
    type SimulateBotExportKind,
    type SimulateMode,
    type SimulateReactionTargetRecord,
    type SimulateRecordedStep,
} from "./simulate-export.js"
import type { WireMessage } from "./testing/fixtures.js"
import type { TestPersonaName, TestRequest } from "./testing/types.js"
import { isTestPersonaName, testPersonaNames } from "./testing/world.js"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "./transport/coordinator-server.js"

const defaultDevHost = "127.0.0.1"
const defaultDevPort = 4317
const defaultWatchDebounceMs = 120
const defaultDisconnectRecoveryTimeoutMs = 15_000
const maxJsonBodyBytes = 256 * 1024
const maxTimelineEntries = 500
const maxRecordedSteps = 500
const maxFailureCodes = 500
const maxReplyRefs = 500
const maxEmittedDispatches = 300
const maxRouteTotals = 200
const maxSseClients = 32
const excessiveRequestThreshold = 5
const watchedExtensions = new Set([".ts", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"])
const devTokenHeader = "x-fluxerly-dev-token"
const ignoredWatchSegments = /(?:^|\/)(?:node_modules|\.git|dist|build|coverage|\.fluxerly)(?:\/|$)/
const devSecurityHeaders: Readonly<Record<string, string>> = {
    "x-frame-options": "DENY",
    "content-security-policy": "frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
}

/** Live server info delivered to `DevEnvironment.onReady` for tests or tooling */
export interface DevServerInfo {
    readonly host: string
    readonly port: number
    readonly url: string
    readonly token: string
    readonly close: () => Promise<void>
    readonly reload: (fresh?: boolean) => Promise<{ readonly ok: boolean; readonly error?: string }>
}

/** Injectable streams, paths and lifecycle hooks for `runDevCommand` */
export interface DevEnvironment {
    readonly output?: NodeJS.WritableStream & CliStreamLike
    readonly errorOutput?: NodeJS.WritableStream & CliStreamLike
    readonly project?: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly platform?: NodeJS.Platform
    /** Override bind host (defaults to 127.0.0.1; tests pass fixtureHost()) */
    readonly host?: string
    /** Optional abort signal that stops the dev server cleanly */
    readonly signal?: AbortSignal
    /** Callback invoked once the local HTTP server is listening */
    readonly onReady?: (info: DevServerInfo) => void
    /** Optional browser launcher override for tests */
    readonly openBrowser?: (url: string) => void
    /** Optional override for the testing package import written by test export */
    readonly testingImportSpecifier?: string
    /** Optional override for disconnect recovery wait timeout */
    readonly disconnectRecoveryTimeoutMs?: number
    /** Optional override for file-watch reload debounce in milliseconds */
    readonly watchDebounceMs?: number
}

/** One REST cost warning flagged for a single simulated user turn */
export interface RestCostWarning {
    readonly kind: "excessive_requests" | "duplicate_get" | "n_plus_one"
    readonly message: string
    readonly count: number
    readonly route?: string
}

/** REST cost analysis captured for one simulated turn */
export interface RestTurnProfile {
    readonly turnId: number
    readonly trigger: string
    readonly totalRequests: number
    readonly byRoute: readonly { readonly route: string; readonly count: number }[]
    readonly warnings: readonly RestCostWarning[]
    readonly timestamp: string
}

/** Concrete JSON-safe embed view sent to the browser UI */
interface DevEmbedView {
    readonly title: string | null
    readonly description: string | null
    readonly color: number | null
    readonly footer: string | null
    readonly fields: readonly { readonly name: string; readonly value: string; readonly inline: boolean }[]
}

/** Concrete JSON-safe reaction pill view sent to the browser UI */
interface DevReactionView {
    readonly emoji: string
    readonly count: number
    readonly byBot: boolean
    readonly userIds: readonly string[]
}

/** Concrete JSON-safe chat message view sent to the browser UI */
interface DevTimelineMessage {
    readonly id: string
    readonly kind: "user" | "bot" | "system"
    readonly author: string
    readonly persona: string | null
    readonly channelId: string | null
    readonly content: string
    readonly embeds: readonly DevEmbedView[]
    readonly reactions: readonly DevReactionView[]
    readonly timestamp: string
    readonly turnRestCount: number | null
    readonly turnWarnings: readonly RestCostWarning[]
}

interface DevRequestView {
    readonly index: number
    readonly method: string
    readonly path: string
    readonly template: string
    readonly matched: boolean
    readonly bodyPreview: string | null
}

interface DevGatewayView {
    readonly kind: "command" | "dispatch"
    readonly label: string
    readonly payloadPreview: string
    readonly timestamp: string
}

interface DevLogView {
    readonly time: string
    readonly level: string
    readonly category: string
    readonly code: string
    readonly message: string
    readonly details: readonly string[]
}

interface DevStateSnapshot {
    readonly entry: string
    readonly entryName: string
    readonly mode: SimulateMode
    readonly botState: string
    readonly persona: TestPersonaName
    readonly personas: readonly {
        readonly name: TestPersonaName
        readonly username: string
        readonly scope: string
    }[]
    readonly world: {
        readonly guildName: string
        readonly guildId: string
        readonly botUsername: string
        readonly botId: string
        readonly channels: readonly { readonly id: string; readonly name: string }[]
        readonly dmChannelId: string
        readonly roles: readonly string[]
        readonly messageCount: number
    }
    readonly activeFault: string | null
    readonly clockOffsetMs: number
    readonly clockOffsetLabel: string
    readonly reloadCount: number
    readonly lastReloadAt: string | null
    readonly lastReloadError: string | null
    readonly messages: readonly DevTimelineMessage[]
    readonly requests: readonly DevRequestView[]
    readonly gateway: readonly DevGatewayView[]
    readonly logs: readonly DevLogView[]
    readonly failures: readonly DevLogView[]
    readonly profiler: {
        readonly totalRequests: number
        readonly totalTurns: number
        readonly totalWarnings: number
        readonly recentTurns: readonly RestTurnProfile[]
        readonly routeTotals: readonly { readonly route: string; readonly count: number }[]
    }
}

interface ParsedDevArgs {
    readonly entry?: string
    readonly dir?: string
    readonly port: number
    readonly mode: SimulateModeOption
    readonly persona: TestPersonaName
    readonly debug: boolean
    readonly noOpen: boolean
}

function parsePort(raw: string): number | undefined {
    if (!/^\d+$/.test(raw)) return undefined
    const port = Number.parseInt(raw, 10)
    return Number.isSafeInteger(port) && port >= 0 && port <= 65_535 ? port : undefined
}

interface MutableDevParseState {
    entry: string | undefined
    dir: string | undefined
    port: number | undefined
    mode: SimulateModeOption | undefined
    persona: TestPersonaName | undefined
    debug: boolean
    noOpen: boolean
}

type DevOptionHandler = (value: string | undefined, state: MutableDevParseState) => string | undefined

const devValueOptionHandlers: Readonly<Record<string, DevOptionHandler>> = {
    "--dir": (value, state) => {
        if (state.dir !== undefined) return "The --dir option was passed more than once"
        if (value === undefined || value.trim() === "" || value.startsWith("-")) return "Missing folder path for --dir"
        state.dir = value
        return undefined
    },
    "--port": (value, state) => {
        if (state.port !== undefined) return "The --port option was passed more than once"
        if (value === undefined || value === "") return "Missing port number for --port"
        const parsedPort = parsePort(value)
        if (parsedPort === undefined) return `Invalid --port value "${value}". Pass an integer from 0 through 65535`
        state.port = parsedPort
        return undefined
    },
    "--mode": (value, state) => {
        if (state.mode !== undefined) return "The --mode option was passed more than once"
        if (value === undefined || value === "")
            return "Missing value for --mode. Supported modes are auto, default and effect"
        const parsedMode = parseModeOption(value)
        if (parsedMode === undefined)
            return `Unsupported --mode value "${value}". Supported modes are auto, default and effect`
        state.mode = parsedMode
        return undefined
    },
    "--persona": (value, state) => {
        if (state.persona !== undefined) return "The --persona option was passed more than once"
        if (value === undefined || value === "")
            return "Missing value for --persona. Supported personas are owner, moderator, member and dm"
        if (!isTestPersonaName(value))
            return `Unsupported --persona value "${value}". Supported personas are owner, moderator, member and dm`
        state.persona = value
        return undefined
    },
}

function parseDevArguments(args: readonly string[]): ParsedDevArgs | "help" | { readonly error: string } {
    const state: MutableDevParseState = {
        entry: undefined,
        dir: undefined,
        port: undefined,
        mode: undefined,
        persona: undefined,
        debug: false,
        noOpen: false,
    }
    for (let index = 0; index < args.length; index++) {
        const arg = args[index] ?? ""
        if (isHelpFlag(arg)) return "help"
        const { flag, inlineValue } = splitOption(arg)
        if (flag === "--debug" || flag === "--no-open") {
            if (inlineValue !== undefined) return { error: `The ${flag} option does not take a value` }
            const alreadySet = flag === "--debug" ? state.debug : state.noOpen
            if (alreadySet) return { error: `The ${flag} option was passed more than once` }
            if (flag === "--debug") state.debug = true
            else state.noOpen = true
            continue
        }
        const handler = Object.hasOwn(devValueOptionHandlers, flag) ? devValueOptionHandlers[flag] : undefined
        if (handler !== undefined) {
            const { value, nextIndex } = readOptionValue(args, index, inlineValue)
            const error = handler(value, state)
            if (error !== undefined) return { error }
            index = nextIndex
            continue
        }
        if (arg.startsWith("-")) return { error: `Unknown option "${arg}" for dev` }
        if (state.entry !== undefined)
            return { error: `Unexpected argument "${arg}". Pass at most one [entry] file path` }
        state.entry = arg
    }
    return {
        ...(state.entry === undefined ? {} : { entry: state.entry }),
        ...(state.dir === undefined ? {} : { dir: state.dir }),
        port: state.port ?? defaultDevPort,
        mode: state.mode ?? "auto",
        persona: state.persona ?? "owner",
        debug: state.debug,
        noOpen: state.noOpen,
    }
}

function formatUrlHost(host: string): string {
    return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
}

function buildAllowedHosts(host: string, port: number): ReadonlySet<string> {
    const formatted = formatUrlHost(host).toLowerCase()
    const allowed = new Set<string>([`${formatted}:${port}`])
    if (port === 80) allowed.add(formatted)
    if (formatted === "127.0.0.1" || formatted === "localhost" || formatted === "[::1]") {
        allowed.add(`127.0.0.1:${port}`)
        allowed.add(`localhost:${port}`)
        allowed.add(`[::1]:${port}`)
        if (port === 80) {
            allowed.add("127.0.0.1")
            allowed.add("localhost")
            allowed.add("[::1]")
        }
    }
    return allowed
}

function buildAllowedOrigins(hosts: ReadonlySet<string>): ReadonlySet<string> {
    const origins = new Set<string>()
    for (const host of hosts) origins.add(`http://${host}`)
    return origins
}

function tokensMatch(provided: string, expected: string): boolean {
    const left = Buffer.from(provided, "utf8")
    const right = Buffer.from(expected, "utf8")
    if (left.length !== right.length) return false
    return timingSafeEqual(left, right)
}

function pushBounded<T>(list: T[], item: T, limit: number): void {
    list.push(item)
    if (list.length > limit) list.splice(0, list.length - limit)
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
    if (!map.has(key) && map.size >= limit) {
        const oldest = map.keys().next().value
        if (oldest !== undefined) map.delete(oldest)
    }
    map.set(key, value)
}

function escapeHtml(text: string): string {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;")
}

/** Normalize concrete Fluxer snowflake segments in a REST path to `:id` templates for cost profiling */
export function normalizeRestRoute(path: string): string {
    return path
        .split("/")
        .map((segment) => (/^\d+$/.test(segment) ? ":id" : segment))
        .join("/")
}

function stableQueryKey(query: Readonly<Record<string, string>>, secrets: readonly string[] = []): string {
    const entries = Object.entries(query).sort(([left], [right]) => left.localeCompare(right))
    if (entries.length === 0) return ""
    return maskText(`?${entries.map(([key, value]) => `${key}=${value}`).join("&")}`, secrets)
}

/** Analyze one turn's REST requests and flag excessive calls, duplicate GETs or N+1 query patterns */
export function profileRestTurn(
    turnId: number,
    trigger: string,
    requests: readonly TestRequest[],
    options: string | { readonly timestamp?: string; readonly secrets?: readonly string[] } = {},
): RestTurnProfile {
    const timestamp = typeof options === "string" ? options : (options.timestamp ?? new Date().toISOString())
    const secrets = typeof options === "string" ? [] : (options.secrets ?? [])
    const routeCounts = new Map<string, number>()
    const exactGetCounts = new Map<string, number>()
    const getTemplateDistinct = new Map<string, Set<string>>()

    for (const request of requests) {
        const maskedPath = maskText(request.path, secrets)
        const template = `${request.method} ${normalizeRestRoute(maskedPath)}`
        routeCounts.set(template, (routeCounts.get(template) ?? 0) + 1)
        if (request.method === "GET") {
            const concrete = `${maskedPath}${stableQueryKey(request.query, secrets)}`
            const exactKey = `GET ${concrete}`
            exactGetCounts.set(exactKey, (exactGetCounts.get(exactKey) ?? 0) + 1)
            const seen = getTemplateDistinct.get(template) ?? new Set<string>()
            seen.add(concrete)
            getTemplateDistinct.set(template, seen)
        }
    }

    const warnings: RestCostWarning[] = []
    if (requests.length >= excessiveRequestThreshold) {
        warnings.push({
            kind: "excessive_requests",
            count: requests.length,
            message: `Turn triggered ${requests.length} REST requests (threshold ${excessiveRequestThreshold}). Consider caching or batching reads`,
        })
    }
    for (const [exactKey, count] of exactGetCounts) {
        if (count >= 2) {
            warnings.push({
                kind: "duplicate_get",
                count,
                route: exactKey,
                message: `Repeated identical request ${exactKey} (${count} times in one turn). Consider preferCache or getOrFetch`,
            })
        }
    }
    for (const [template, distinctPaths] of getTemplateDistinct) {
        if (distinctPaths.size >= 3) {
            warnings.push({
                kind: "n_plus_one",
                count: distinctPaths.size,
                route: template,
                message: `Possible N+1 pattern on ${template} (${distinctPaths.size} distinct requests in one turn). Consider enabling cache or batching`,
            })
        }
    }

    const byRoute = [...routeCounts.entries()]
        .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
        .map(([route, count]) => ({ route, count }))

    return {
        turnId,
        trigger: maskText(trigger, secrets),
        totalRequests: requests.length,
        byRoute,
        warnings,
        timestamp,
    }
}

function countRawHeader(rawHeaders: readonly string[], name: string): number {
    let count = 0
    for (let index = 0; index < rawHeaders.length; index += 2) {
        if (rawHeaders[index]?.toLowerCase() === name) count += 1
    }
    return count
}

function configuredSecrets(botOptions: Readonly<Record<string, unknown>>): readonly string[] {
    const token = botOptions.token
    return typeof token === "string" && token.length >= 6 ? [token] : []
}

function maskExportValue(value: unknown, secrets: readonly string[]): unknown {
    if (typeof value === "string") return maskText(value, secrets)
    if (Array.isArray(value)) return value.map((item) => maskExportValue(item, secrets))
    if (typeof value === "object" && value !== null) {
        return maskDetails(value as Readonly<Record<string, unknown>>, secrets)
    }
    return value
}

function asEmbedView(raw: unknown, secrets: readonly string[] = []): DevEmbedView {
    if (typeof raw !== "object" || raw === null) {
        return { title: null, description: null, color: null, footer: null, fields: [] }
    }
    const obj = raw as {
        readonly title?: unknown
        readonly description?: unknown
        readonly color?: unknown
        readonly footer?: { readonly text?: unknown } | null
        readonly fields?: readonly unknown[]
    }
    const fields: { readonly name: string; readonly value: string; readonly inline: boolean }[] = []
    if (Array.isArray(obj.fields)) {
        for (const item of obj.fields) {
            if (typeof item !== "object" || item === null) continue
            const field = item as { readonly name?: unknown; readonly value?: unknown; readonly inline?: unknown }
            if (typeof field.name === "string" && typeof field.value === "string") {
                fields.push({
                    name: maskText(field.name, secrets),
                    value: maskText(field.value, secrets),
                    inline: field.inline === true,
                })
            }
        }
    }
    return {
        title: typeof obj.title === "string" ? maskText(obj.title, secrets) : null,
        description: typeof obj.description === "string" ? maskText(obj.description, secrets) : null,
        color: typeof obj.color === "number" ? obj.color : null,
        footer: typeof obj.footer?.text === "string" ? maskText(obj.footer.text, secrets) : null,
        fields,
    }
}

function asLogView(record: LogRecord, secrets: readonly string[] = []): DevLogView {
    return {
        time: record.time,
        level: record.level,
        category: record.category,
        code: record.code,
        message: maskText(record.message, secrets),
        details: formatLogDetails(record).map((detail) => maskText(detail, secrets)),
    }
}

function asRequestView(request: TestRequest, index: number, secrets: readonly string[] = []): DevRequestView {
    const maskedPath = maskText(request.path, secrets)
    return {
        index,
        method: request.method,
        path: `${maskedPath}${stableQueryKey(request.query, secrets)}`,
        template: normalizeRestRoute(maskedPath),
        matched: request.matched,
        bodyPreview: request.body === undefined ? null : maskPayload(request.body, secrets),
    }
}

function openUrlInBrowser(url: string, platform: NodeJS.Platform): void {
    const [command, args]: readonly [string, readonly string[]] =
        platform === "darwin"
            ? ["open", [url]]
            : platform === "win32"
              ? ["cmd", ["/c", "start", "", url]]
              : ["xdg-open", [url]]
    try {
        const child = spawn(command, args, { stdio: "ignore", detached: true, windowsHide: true })
        child.once("error", () => {
            // allow-silent: Browser launch is optional and the local URL is always printed in the terminal
        })
        child.unref()
    } catch {
        // allow-silent: Browser launch is optional and the local URL is always printed in the terminal
    }
}

interface DevActiveFault {
    readonly status: number
    readonly matcher: string
    readonly label: string
    readonly route: { requests(): readonly TestRequest[]; remove(): void }
    readonly routeVar: string | undefined
}

interface DevTimelineEntry {
    readonly id: string
    readonly kind: "user" | "bot" | "system"
    readonly author: string
    readonly persona: string | null
    readonly channelId: string | null
    readonly content: string
    readonly embeds: readonly DevEmbedView[]
    readonly timestamp: string
    readonly turnRestCount: number | null
    readonly turnWarnings: readonly RestCostWarning[]
}

interface DevRuntimeState {
    bot: SimulateBotAdapter
    loadedModule: Record<string, unknown>
    botOptions: Readonly<Record<string, unknown>>
    botExportKind: SimulateBotExportKind
    mode: SimulateMode
    persona: TestPersonaName
    stepSeq: number
    faultSeq: number
    turnSeq: number
    reloadCount: number
    lastReloadAt: string | null
    lastReloadError: string | null
    activeFault: DevActiveFault | undefined
    readonly replyRefs: Map<string, { readonly stepVar: string; readonly index: number }>
    readonly steps: SimulateRecordedStep[]
    readonly failureCodes: string[]
    seenFailures: number
    readonly timeline: DevTimelineEntry[]
    readonly emittedDispatches: DevGatewayView[]
    readonly profilerTurns: RestTurnProfile[]
    readonly routeTotals: Map<string, number>
    totalProfiledRequests: number
    totalProfilerWarnings: number
}

function checkActiveFault(state: DevRuntimeState): DevActiveFault | undefined {
    if (state.activeFault === undefined) return undefined
    if (state.activeFault.route.requests().length > 0) {
        state.activeFault = undefined
        return undefined
    }
    return state.activeFault
}

function recordBotReplies(
    state: DevRuntimeState,
    replies: readonly WireMessage[],
    stepVar?: string,
    profile?: RestTurnProfile,
): void {
    const timestamp = new Date().toISOString()
    const secrets = configuredSecrets(state.botOptions)
    for (let index = 0; index < replies.length; index++) {
        const reply = replies[index]!
        if (stepVar) setBoundedMap(state.replyRefs, reply.id, { stepVar, index }, maxReplyRefs)
        pushBounded(
            state.timeline,
            {
                id: reply.id,
                kind: "bot",
                author: `@${state.bot.world.botUser.username}`,
                persona: null,
                channelId: reply.channel_id,
                content: maskText(reply.content, secrets),
                embeds: reply.embeds.map((embed) => asEmbedView(embed, secrets)),
                timestamp,
                turnRestCount: profile && index === replies.length - 1 ? profile.totalRequests : null,
                turnWarnings: profile && index === replies.length - 1 ? profile.warnings : [],
            },
            maxTimelineEntries,
        )
    }
}

function showSeededMessages(state: DevRuntimeState) {
    const { world } = state.bot
    const seeded = [...world.messages.values()].filter((message) => message.author.id === world.botUser.id)
    recordBotReplies(state, seeded.slice(-maxTimelineEntries))
}

function recordDevDelivery(
    state: DevRuntimeState,
    stepVar: string,
    replies: readonly WireMessage[],
    profile: RestTurnProfile,
) {
    const requests = state.bot.requests()
    const { attempts, roleRequests } = recordedRequests(requests.slice(requests.length - profile.totalRequests))
    if (attempts !== replies.length) {
        pushBounded(
            state.timeline,
            {
                id: `attempts-${stepVar}`,
                kind: "system",
                author: "system",
                persona: null,
                channelId: null,
                content: `Message sends: ${attempts} attempted, ${replies.length} delivered`,
                embeds: [],
                timestamp: new Date().toISOString(),
                turnRestCount: null,
                turnWarnings: [],
            },
            maxTimelineEntries,
        )
    }
    recordBotReplies(state, replies, stepVar, profile)
    const secrets = configuredSecrets(state.botOptions)
    return { attempts, roleRequests, replies: replies.map((reply) => maskText(reply.content, secrets)) }
}

function recordTurnProfile(options: {
    readonly state: DevRuntimeState
    readonly trigger: string
    readonly beforeRequestCount: number
    readonly output: NodeJS.WritableStream & CliStreamLike
    readonly theme: CliTheme
    readonly secrets?: readonly string[]
}): RestTurnProfile {
    const { state, trigger, beforeRequestCount, output, theme } = options
    const secrets = options.secrets ?? configuredSecrets(state.botOptions)
    const turnRequests = state.bot.requests().slice(beforeRequestCount)
    const profile = profileRestTurn(++state.turnSeq, trigger, turnRequests, { secrets })
    state.totalProfiledRequests += profile.totalRequests
    state.totalProfilerWarnings += profile.warnings.length
    for (const item of profile.byRoute) {
        setBoundedMap(
            state.routeTotals,
            item.route,
            (state.routeTotals.get(item.route) ?? 0) + item.count,
            maxRouteTotals,
        )
    }
    state.profilerTurns.push(profile)
    if (state.profilerTurns.length > 50) state.profilerTurns.shift()
    if (profile.warnings.length > 0) {
        const plain = theme.capabilities.color === "none"
        for (const warning of profile.warnings) {
            const line = `[rest-profiler] ${warning.message}`
            output.write(`${plain ? line : theme.gold(line)}\n`)
        }
    }
    return profile
}

function syncFailureCodes(state: DevRuntimeState): readonly LogRecord[] {
    const all = state.bot.failures()
    if (all.length <= state.seenFailures) return []
    const fresh = all.slice(state.seenFailures)
    state.seenFailures = all.length
    for (const record of fresh) pushBounded(state.failureCodes, record.code, maxFailureCodes)
    return fresh
}

function buildSnapshot(entryPath: string, state: DevRuntimeState): DevStateSnapshot {
    const { world } = state.bot
    const fault = checkActiveFault(state)
    const offset = state.bot.clockOffsetMs()
    const secrets = configuredSecrets(state.botOptions)
    const commands: DevGatewayView[] = state.bot.commands().map((command) => ({
        kind: "command",
        label: `OP ${command.op}${command.shardId === null ? "" : ` (shard ${command.shardId})`}`,
        payloadPreview: maskPayload(command.d, secrets),
        timestamp: "",
    }))
    const gateway: DevGatewayView[] = [...commands, ...state.emittedDispatches].slice(-120)
    const messages: DevTimelineMessage[] = state.timeline.slice(-150).map((entry) => ({
        ...entry,
        reactions:
            entry.kind === "system"
                ? []
                : world.reactions(entry.id).map((reaction) => ({
                      emoji: reaction.emoji,
                      count: reaction.count,
                      byBot: reaction.byBot,
                      userIds: [...reaction.userIds],
                  })),
    }))
    const routeTotals = [...state.routeTotals.entries()]
        .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
        .map(([route, count]) => ({ route, count }))
    return {
        entry: entryPath,
        entryName: basename(entryPath),
        mode: state.mode,
        botState: state.bot.state(),
        persona: state.persona,
        personas: testPersonaNames.map((name) => {
            const persona = world.personas[name]
            return {
                name,
                username: persona.user.username,
                scope: persona.guildId === undefined ? `dm:${persona.channelId}` : `#${world.channel.name}`,
            }
        }),
        world: {
            guildName: world.guild.name,
            guildId: world.guild.id,
            botUsername: world.botUser.username,
            botId: world.botUser.id,
            channels: [...world.channels.values()].map((channel) => ({ id: channel.id, name: channel.name })),
            dmChannelId: world.dmChannel.id,
            roles: [...world.roles.values()].map((role) => role.name),
            messageCount: world.messages.size,
        },
        activeFault: fault?.label ?? null,
        clockOffsetMs: offset,
        clockOffsetLabel: `+${formatDurationMs(offset)}`,
        reloadCount: state.reloadCount,
        lastReloadAt: state.lastReloadAt,
        lastReloadError: state.lastReloadError,
        messages,
        requests: state.bot
            .requests()
            .slice(-150)
            .map((req, idx) => asRequestView(req, idx + 1, secrets)),
        gateway,
        logs: state.bot
            .logs()
            .slice(-150)
            .map((record) => asLogView(record, secrets)),
        failures: state.bot
            .failures()
            .slice(-100)
            .map((record) => asLogView(record, secrets)),
        profiler: {
            totalRequests: state.totalProfiledRequests,
            totalTurns: state.turnSeq,
            totalWarnings: state.totalProfilerWarnings,
            recentTurns: [...state.profilerTurns].reverse().slice(0, 25),
            routeTotals,
        },
    }
}

async function readJsonBody(
    request: IncomingMessage,
): Promise<
    | { readonly ok: true; readonly body: string }
    | { readonly ok: false; readonly status: number; readonly error: string }
> {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of request) {
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer)
        total += buf.length
        if (total > maxJsonBodyBytes) return { ok: false, status: 413, error: "Request body exceeds 256 KB limit" }
        chunks.push(buf)
    }
    return { ok: true, body: Buffer.concat(chunks).toString("utf8") }
}

function sendJson(response: ServerResponse, status: number, payload: string): void {
    if (response.writableEnded || response.destroyed) return
    response.writeHead(status, {
        ...devSecurityHeaders,
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
    })
    response.end(payload)
}

function sendErrorJson(response: ServerResponse, status: number, error: string, secrets: readonly string[] = []): void {
    const body: { readonly ok: false; readonly error: string } = { ok: false, error: maskText(error, secrets) }
    sendJson(response, status, JSON.stringify(body))
}

function renderDevHtml(entryName: string, devToken: string): string {
    const safeTitle = escapeHtml(entryName)
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Fluxerly Dev: ${safeTitle}</title>
<style>
:root{
  --bg:#070a26;--bg-elev:#0c1133;--surface:#111842;--surface-2:#172054;--border:#25306b;
  --text:#eef2ff;--muted:#9aa5ce;--cyan:#46e3ef;--violet:#a57cff;--gold:#ecc46e;
  --ok:#7fe3a6;--err:#ff8f9c;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  --sans:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;
}
*{box-sizing:border-box}
html,body{margin:0;height:100%;background:var(--bg);color:var(--text);font-family:var(--sans);font-size:14px}
button,input,textarea{font:inherit;color:inherit}
.app{display:grid;grid-template-rows:52px 1fr;height:100vh;overflow:hidden}
header{display:flex;align-items:center;justify-content:space-between;padding:0 16px;background:var(--bg-elev);border-bottom:1px solid var(--border);gap:12px}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;letter-spacing:.01em}
.brand-mark{color:var(--cyan);font-size:18px}
.pill{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:999px;font-size:12px;border:1px solid var(--border);background:var(--surface)}
.pill.ok{border-color:rgba(127,227,166,.45);color:var(--ok)}
.pill.warn{border-color:rgba(236,196,110,.5);color:var(--gold)}
.pill.err{border-color:rgba(255,143,156,.5);color:var(--err)}
.pill.cyan{border-color:rgba(70,227,239,.45);color:var(--cyan)}
.actions{display:flex;align-items:center;gap:8px}
.btn{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:6px 11px;cursor:pointer;transition:border-color .15s,background .15s}
.btn:hover{border-color:var(--cyan);background:var(--surface-2)}
.btn.primary{background:linear-gradient(135deg,rgba(70,227,239,.22),rgba(165,124,255,.22));border-color:rgba(70,227,239,.55);color:var(--text);font-weight:600}
.btn.active{border-color:var(--cyan);background:rgba(70,227,239,.16);color:var(--cyan)}
.btn.danger{border-color:rgba(255,143,156,.45);color:var(--err)}
.btn.small{padding:3px 8px;font-size:12px;border-radius:6px}
main{display:grid;grid-template-columns:250px minmax(360px,1fr) 410px;min-height:0}
aside,.chat,.inspector{display:flex;flex-direction:column;min-height:0}
aside{background:var(--bg-elev);border-right:1px solid var(--border);padding:14px;gap:16px;overflow-y:auto}
.panel-title{font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin:0 0 8px}
.stack{display:flex;flex-direction:column;gap:6px}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:6px}
.persona-btn{text-align:left;display:flex;flex-direction:column;gap:2px;padding:8px 10px}
.persona-sub{font-size:11px;color:var(--muted);font-family:var(--mono)}
.world-kv{font-size:12px;color:var(--muted);line-height:1.55}
.world-kv strong{color:var(--text);font-weight:600}
.chat{background:var(--bg);border-right:1px solid var(--border)}
.banner{padding:9px 14px;font-size:12px;border-bottom:1px solid var(--border);display:none;align-items:center;justify-content:space-between;gap:10px}
.banner.show{display:flex}
.banner.err{background:rgba(255,143,156,.12);color:var(--err)}
.banner.warn{background:rgba(236,196,110,.12);color:var(--gold)}
.timeline{flex:1;overflow-y:auto;padding:16px;display:flex;flex-direction:column;gap:12px}
.empty{margin:auto;text-align:center;color:var(--muted);max-width:340px;line-height:1.6}
.msg{background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:6px}
.msg.bot{border-color:rgba(70,227,239,.3)}
.msg.system{background:transparent;border-style:dashed;color:var(--muted);font-size:12px;padding:7px 10px}
.msg-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px}
.msg-author{font-weight:600;color:var(--cyan)}
.msg.user .msg-author{color:var(--violet)}
.msg-meta{color:var(--muted);font-family:var(--mono);font-size:11px;display:flex;align-items:center;gap:8px}
.msg-body{white-space:pre-wrap;word-break:break-word;line-height:1.45}
.embed{border-left:3px solid var(--cyan);background:var(--bg-elev);border-radius:6px;padding:8px 10px;margin-top:4px;display:flex;flex-direction:column;gap:4px}
.embed-title{font-weight:600}
.embed-desc{color:var(--muted);font-size:13px;white-space:pre-wrap}
.embed-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:6px;margin-top:4px}
.embed-field-name{font-size:11px;color:var(--muted);font-weight:600}
.embed-footer{font-size:11px;color:var(--muted);margin-top:4px}
.reactions{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px;align-items:center}
.rx{background:var(--bg-elev);border:1px solid var(--border);border-radius:999px;padding:2px 8px;font-size:12px;cursor:pointer}
.rx:hover{border-color:var(--cyan)}
.msg-warn{margin-top:4px;padding:6px 8px;border-radius:6px;background:rgba(236,196,110,.12);border:1px solid rgba(236,196,110,.35);color:var(--gold);font-size:12px}
.composer{display:flex;gap:8px;padding:12px;background:var(--bg-elev);border-top:1px solid var(--border);align-items:center}
.composer input{flex:1;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:9px 12px;outline:none}
.composer input:focus{border-color:var(--cyan)}
.inspector{background:var(--bg-elev)}
.tabs{display:flex;border-bottom:1px solid var(--border);padding:0 10px;gap:4px}
.tab{background:transparent;border:none;border-bottom:2px solid transparent;padding:11px 10px;cursor:pointer;color:var(--muted);font-weight:600;font-size:13px}
.tab.active{color:var(--cyan);border-bottom-color:var(--cyan)}
.tab-panel{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:8px}
.card{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:8px 10px;font-family:var(--mono);font-size:12px;word-break:break-word}
.card.warn{border-color:rgba(236,196,110,.45)}
.card.err{border-color:rgba(255,143,156,.5)}
.card-sub{color:var(--muted);font-size:11px;margin-top:4px;white-space:pre-wrap}
.stat-row{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:4px}
.stat{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:8px;text-align:center}
.stat-val{font-size:18px;font-weight:700;color:var(--cyan)}
.stat-lbl{font-size:11px;color:var(--muted)}
.modal-backdrop{position:fixed;inset:0;background:rgba(4,6,20,.75);display:none;align-items:center;justify-content:center;padding:24px;z-index:20}
.modal-backdrop.open{display:flex}
.modal{background:var(--bg-elev);border:1px solid var(--border);border-radius:12px;width:min(820px,96vw);max-height:85vh;display:flex;flex-direction:column;overflow:hidden}
.modal-head{display:flex;align-items:center;justify-content:space-between;padding:12px 16px;border-bottom:1px solid var(--border)}
.modal pre{margin:0;padding:16px;overflow:auto;font-family:var(--mono);font-size:12px;line-height:1.5;background:var(--bg);color:var(--text);flex:1}
@media (max-width:1024px){main{grid-template-columns:220px 1fr}.inspector{display:none}}
</style>
</head>
<body>
<div class="app">
  <header>
    <div class="brand">
      <span class="brand-mark">&#8776;</span>
      <span>Fluxerly Dev</span>
      <span class="pill cyan" id="entryPill">${safeTitle}</span>
      <span class="pill" id="modePill">auto</span>
      <span class="pill ok" id="reloadPill">Live</span>
    </div>
    <div class="actions">
      <button class="btn small" id="reloadBtn" type="button">Reload</button>
      <button class="btn small" id="resetBtn" type="button">Reset</button>
      <button class="btn small primary" id="exportBtn" type="button">Export node:test</button>
    </div>
  </header>
  <main>
    <aside>
      <div>
        <h2 class="panel-title">Persona</h2>
        <div class="stack" id="personaList"></div>
      </div>
      <div>
        <h2 class="panel-title">Fault injection</h2>
        <div class="grid2">
          <button class="btn small" data-fault="429" type="button">429</button>
          <button class="btn small" data-fault="403" type="button">403</button>
          <button class="btn small" data-fault="disconnect" type="button">Disconnect</button>
          <button class="btn small" data-fault="clear" type="button">Clear</button>
        </div>
        <div style="margin-top:6px;font-size:12px;color:var(--muted)" id="faultStatus">Active fault: none</div>
      </div>
      <div>
        <h2 class="panel-title">Simulated clock</h2>
        <div class="grid2">
          <button class="btn small" data-clock="+30s" type="button">+30s</button>
          <button class="btn small" data-clock="+5m" type="button">+5m</button>
        </div>
        <div style="display:flex;gap:6px;margin-top:6px">
          <input id="customClock" placeholder="+1h" style="flex:1;min-width:0;background:var(--surface);border:1px solid var(--border);border-radius:6px;padding:4px 8px;font-size:12px">
          <button class="btn small" id="customClockBtn" type="button">Jump</button>
        </div>
        <div style="margin-top:6px;font-size:12px;color:var(--muted)" id="clockStatus">Offset: +0ms</div>
      </div>
      <div>
        <h2 class="panel-title">TestWorld</h2>
        <div class="world-kv" id="worldInfo"></div>
      </div>
    </aside>
    <section class="chat">
      <div class="banner err" id="reloadBanner"></div>
      <div class="banner warn" id="profilerBanner"></div>
      <div class="timeline" id="timeline"></div>
      <form class="composer" id="composerForm">
        <span class="pill cyan" id="activePersonaBadge">owner</span>
        <input id="messageInput" autocomplete="off" placeholder="Send a message to the bot (for example !ping)">
        <button class="btn primary" type="submit">Send</button>
      </form>
    </section>
    <section class="inspector">
      <div class="tabs">
        <button class="tab active" data-tab="rest" type="button">REST</button>
        <button class="tab" data-tab="gateway" type="button">Gateway</button>
        <button class="tab" data-tab="logs" type="button">Logs</button>
      </div>
      <div class="tab-panel" id="inspectorBody"></div>
    </section>
  </main>
</div>
<div class="modal-backdrop" id="exportModal">
  <div class="modal">
    <div class="modal-head">
      <strong id="exportFilename">session.test.ts</strong>
      <div class="actions">
        <button class="btn small" id="copyExportBtn" type="button">Copy</button>
        <button class="btn small primary" id="downloadExportBtn" type="button">Download</button>
        <button class="btn small" id="closeExportBtn" type="button">Close</button>
      </div>
    </div>
    <pre id="exportCode"></pre>
  </div>
</div>
<script>
const DEV_TOKEN = ${JSON.stringify(devToken)};
const state = { snapshot: null, tab: "rest", history: [], historyIdx: -1, exportData: null };
const el = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");

async function postJson(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", "${devTokenHeader}": DEV_TOKEN },
    body: JSON.stringify(body),
  });
  return res.json();
}

function renderPersonas(snap) {
  el("personaList").innerHTML = snap.personas.map((p) => {
    const active = p.name === snap.persona ? " active" : "";
    return '<button class="btn persona-btn' + active + '" data-persona="' + esc(p.name) + '" type="button">'
      + '<span>' + esc(p.name) + '</span>'
      + '<span class="persona-sub">@' + esc(p.username) + ' · ' + esc(p.scope) + '</span>'
      + '</button>';
  }).join("");
  el("activePersonaBadge").textContent = snap.persona;
}

function renderEmbed(embed) {
  const border = embed.color !== null ? "#" + embed.color.toString(16).padStart(6, "0") : "var(--cyan)";
  const fields = embed.fields.length ? '<div class="embed-fields">' + embed.fields.map((f) =>
    '<div><div class="embed-field-name">' + esc(f.name) + '</div><div>' + esc(f.value) + '</div></div>'
  ).join("") + '</div>' : "";
  return '<div class="embed" style="border-left-color:' + border + '">'
    + (embed.title ? '<div class="embed-title">' + esc(embed.title) + '</div>' : "")
    + (embed.description ? '<div class="embed-desc">' + esc(embed.description) + '</div>' : "")
    + fields
    + (embed.footer ? '<div class="embed-footer">' + esc(embed.footer) + '</div>' : "")
    + '</div>';
}

function renderTimeline(snap) {
  const box = el("timeline");
  if (!snap.messages.length) {
    box.innerHTML = '<div class="empty">Send a message below to talk to your bot offline. Edits to <strong>' + esc(snap.entryName) + '</strong> hot-reload automatically while keeping TestWorld state.</div>';
    return;
  }
  box.innerHTML = snap.messages.map((m) => {
    if (m.kind === "system") return '<div class="msg system">' + esc(m.content) + '</div>';
    const embeds = m.embeds.map(renderEmbed).join("");
    const rxPills = m.reactions.map((r) =>
      '<button class="rx" data-rx-id="' + esc(m.id) + '" data-rx-emoji="' + esc(r.emoji) + '" type="button">' + esc(r.emoji) + ' ' + r.count + '</button>'
    ).join("");
    const existingRx = new Set(m.reactions.map((r) => r.emoji));
    const quickRx = m.kind === "bot"
      ? ["👍","✅","❌"].filter((em) => !existingRx.has(em)).map((em) => '<button class="rx" data-rx-id="' + esc(m.id) + '" data-rx-emoji="' + em + '" type="button">' + em + '</button>').join("")
      : "";
    const restBadge = m.turnRestCount !== null
      ? '<span class="pill ' + (m.turnWarnings.length ? 'warn' : 'ok') + '">' + m.turnRestCount + ' REST</span>'
      : "";
    const warns = m.turnWarnings.map((w) => '<div class="msg-warn">' + esc(w.message) + '</div>').join("");
    return '<div class="msg ' + esc(m.kind) + '">'
      + '<div class="msg-head"><span class="msg-author">' + esc(m.author) + '</span>'
      + '<span class="msg-meta">' + restBadge + '<span>' + esc(m.id) + '</span></span></div>'
      + '<div class="msg-body">' + esc(m.content || (m.embeds.length ? "" : "(empty message)")) + '</div>'
      + embeds
      + '<div class="reactions">' + rxPills + quickRx + '</div>'
      + warns
      + '</div>';
  }).join("");
  box.scrollTop = box.scrollHeight;
}

function renderInspector(snap) {
  const body = el("inspectorBody");
  if (state.tab === "rest") {
    const p = snap.profiler;
    const stats = '<div class="stat-row">'
      + '<div class="stat"><div class="stat-val">' + p.totalRequests + '</div><div class="stat-lbl">REST calls</div></div>'
      + '<div class="stat"><div class="stat-val">' + p.totalTurns + '</div><div class="stat-lbl">Turns</div></div>'
      + '<div class="stat"><div class="stat-val" style="color:' + (p.totalWarnings ? 'var(--gold)' : 'var(--ok)') + '">' + p.totalWarnings + '</div><div class="stat-lbl">Cost warnings</div></div>'
      + '</div>';
    const turnCards = p.recentTurns.filter((t) => t.warnings.length > 0).map((t) =>
      '<div class="card warn"><strong>Turn #' + t.turnId + ' (' + esc(t.trigger) + ') · ' + t.totalRequests + ' REST</strong>'
      + t.warnings.map((w) => '<div class="card-sub">' + esc(w.message) + '</div>').join("")
      + '</div>'
    ).join("");
    const reqCards = [...snap.requests].reverse().map((r) =>
      '<div class="card"><div><strong>' + esc(r.method) + '</strong> ' + esc(r.path) + ' <span style="color:var(--muted)">(' + (r.matched ? "matched" : "unmatched") + ')</span></div>'
      + (r.bodyPreview ? '<div class="card-sub">' + esc(r.bodyPreview) + '</div>' : "")
      + '</div>'
    ).join("") || '<div class="card">No HTTP requests recorded yet</div>';
    body.innerHTML = stats + turnCards + reqCards;
    return;
  }
  if (state.tab === "gateway") {
    body.innerHTML = [...snap.gateway].reverse().map((g) =>
      '<div class="card"><div><strong>[' + esc(g.kind) + ']</strong> ' + esc(g.label) + '</div>'
      + '<div class="card-sub">' + esc(g.payloadPreview) + '</div></div>'
    ).join("") || '<div class="card">No gateway traffic recorded yet</div>';
    return;
  }
  body.innerHTML = [...snap.logs].reverse().map((l) => {
    const cls = l.level === "error" || l.level === "fatal" ? " err" : l.level === "warn" ? " warn" : "";
    const details = l.details.length ? '<div class="card-sub">' + l.details.map(esc).join("\\n") + '</div>' : "";
    return '<div class="card' + cls + '"><div><strong>[' + esc(l.level) + ']</strong> ' + esc(l.code) + '</div>'
      + '<div class="card-sub">' + esc(l.message) + '</div>' + details + '</div>';
  }).join("") || '<div class="card">No log records captured yet</div>';
}

function render(snap) {
  state.snapshot = snap;
  el("entryPill").textContent = snap.entryName;
  el("modePill").textContent = snap.mode + " mode";
  const rp = el("reloadPill");
  if (snap.lastReloadError) {
    rp.className = "pill err";
    rp.textContent = "Reload error";
    el("reloadBanner").textContent = "Hot reload failed (previous bot kept running): " + snap.lastReloadError;
    el("reloadBanner").classList.add("show");
  } else {
    rp.className = "pill ok";
    rp.textContent = snap.reloadCount > 0 ? "Reloaded #" + snap.reloadCount : "Live";
    el("reloadBanner").classList.remove("show");
  }
  const latestWarnTurn = snap.profiler.recentTurns.find((t) => t.warnings.length > 0);
  if (latestWarnTurn) {
    el("profilerBanner").textContent = "REST profiler: " + latestWarnTurn.warnings[0].message;
    el("profilerBanner").classList.add("show");
  } else {
    el("profilerBanner").classList.remove("show");
  }
  el("faultStatus").textContent = "Active fault: " + (snap.activeFault || "none");
  el("clockStatus").textContent = "Offset: " + snap.clockOffsetLabel;
  el("worldInfo").innerHTML = '<div><strong>' + esc(snap.world.guildName) + '</strong> (' + esc(snap.world.guildId) + ')</div>'
    + '<div>Bot: @' + esc(snap.world.botUsername) + '</div>'
    + '<div>Channels: ' + snap.world.channels.map((c) => '#' + esc(c.name)).join(', ') + '</div>'
    + '<div>Messages: ' + snap.world.messageCount + ' · State: ' + esc(snap.botState) + '</div>';
  renderPersonas(snap);
  renderTimeline(snap);
  renderInspector(snap);
}

el("personaList").addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-persona]");
  if (btn) postJson("/api/persona", { persona: btn.dataset.persona });
});
document.querySelectorAll("[data-fault]").forEach((btn) => {
  btn.addEventListener("click", () => postJson("/api/fault", { action: btn.dataset.fault }));
});
document.querySelectorAll("[data-clock]").forEach((btn) => {
  btn.addEventListener("click", () => postJson("/api/clock", { duration: btn.dataset.clock }));
});
el("customClockBtn").addEventListener("click", () => {
  const val = el("customClock").value.trim();
  if (val) { postJson("/api/clock", { duration: val }); el("customClock").value = ""; }
});
el("reloadBtn").addEventListener("click", () => postJson("/api/reload", {}));
el("resetBtn").addEventListener("click", () => postJson("/api/reset", {}));
el("timeline").addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-rx-id]");
  if (btn) postJson("/api/react", { messageId: btn.dataset.rxId, emoji: btn.dataset.rxEmoji });
});
document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    btn.classList.add("active");
    state.tab = btn.dataset.tab;
    if (state.snapshot) renderInspector(state.snapshot);
  });
});
el("composerForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const input = el("messageInput");
  const text = input.value.trim();
  if (!text) return;
  state.history.push(text);
  state.historyIdx = state.history.length;
  input.value = "";
  await postJson("/api/say", { content: text });
});
el("messageInput").addEventListener("keydown", (ev) => {
  if (ev.key === "ArrowUp" && state.history.length) {
    ev.preventDefault();
    state.historyIdx = Math.max(0, state.historyIdx - 1);
    el("messageInput").value = state.history[state.historyIdx] || "";
  } else if (ev.key === "ArrowDown" && state.history.length) {
    ev.preventDefault();
    state.historyIdx = Math.min(state.history.length, state.historyIdx + 1);
    el("messageInput").value = state.history[state.historyIdx] || "";
  }
});
el("exportBtn").addEventListener("click", async () => {
  const data = await (await fetch("/api/export")).json();
  state.exportData = data;
  el("exportFilename").textContent = data.filename;
  el("exportCode").textContent = data.source;
  el("exportModal").classList.add("open");
});
el("closeExportBtn").addEventListener("click", () => el("exportModal").classList.remove("open"));
el("copyExportBtn").addEventListener("click", async () => {
  if (state.exportData && navigator.clipboard) await navigator.clipboard.writeText(state.exportData.source);
});
el("downloadExportBtn").addEventListener("click", () => {
  if (!state.exportData) return;
  const blob = new Blob([state.exportData.source], { type: "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = state.exportData.filename;
  a.click();
  URL.revokeObjectURL(a.href);
});

const events = new EventSource("/api/events");
events.addEventListener("snapshot", (ev) => render(JSON.parse(ev.data)));
events.addEventListener("update", (ev) => render(JSON.parse(ev.data)));
events.addEventListener("reload", (ev) => render(JSON.parse(ev.data)));
fetch("/api/state").then((r) => r.json()).then(render);
</script>
</body>
</html>
`
}

function shouldReloadForFile(filename: string): boolean {
    const normalized = filename.replaceAll("\\", "/")
    if (
        ignoredWatchSegments.test(normalized) ||
        normalized.endsWith("~") ||
        normalized.endsWith(".swp") ||
        normalized.endsWith(".tmp") ||
        /\.test\.[cm]?[jt]s$/i.test(normalized)
    )
        return false
    return watchedExtensions.has(extname(normalized).toLowerCase())
}

function createDirectoryWatcher(dir: string, onChange: (filename: string) => void): FSWatcher | undefined {
    const listener = (_event: string, filename: string | Buffer | null) => {
        if (filename === null) return
        const text = typeof filename === "string" ? filename : filename.toString("utf8")
        if (shouldReloadForFile(text)) onChange(text)
    }
    try {
        return watch(dir, { recursive: true }, listener)
    } catch {
        // allow-silent: Fall back to non-recursive watch when the platform does not support recursive fs.watch
        try {
            return watch(dir, { recursive: false }, listener)
        } catch {
            // allow-silent: Dev server remains functional with manual Reload even if fs.watch is unavailable
            return undefined
        }
    }
}

/** Run `fluxerly dev [entry]` and resolve its exit code (0 or 1), "help" or "usage" */
export async function runDevCommand(
    argv: readonly string[],
    environment: DevEnvironment = {},
): Promise<0 | 1 | "usage" | "help"> {
    const output = environment.output ?? process.stdout
    const errorOutput = environment.errorOutput ?? process.stderr
    const project = environment.project ?? process.cwd()
    const env = environment.env ?? process.env
    const platform = environment.platform ?? process.platform
    const host = environment.host ?? defaultDevHost
    const disconnectRecoveryTimeoutMs = environment.disconnectRecoveryTimeoutMs ?? defaultDisconnectRecoveryTimeoutMs
    const watchDebounceMs = environment.watchDebounceMs ?? defaultWatchDebounceMs

    const theme = createCliTheme(output, { env, platform })
    const writeError = createCliErrorWriter(errorOutput, { env, platform })
    const plain = theme.capabilities.color === "none"

    const parsed = parseDevArguments(argv)
    if (parsed === "help") return "help"
    if ("error" in parsed) {
        writeError(parsed.error)
        return "usage"
    }

    const targetDir = parsed.dir === undefined ? project : resolve(project, parsed.dir)
    const resolvedEntry = resolveEntryFile(targetDir, parsed.entry, "dev")
    if (typeof resolvedEntry !== "string") {
        writeError(resolvedEntry.error, resolvedEntry.hint)
        return 1
    }

    const loaded = await loadBotModule(resolvedEntry)
    if ("error" in loaded) {
        writeError(loaded.error, loaded.hint)
        return 1
    }

    const initialMode = detectMode(resolvedEntry, parsed.mode, loaded.options)
    let initialBot: SimulateBotAdapter
    try {
        initialBot = await bootSessionBot(initialMode, loaded.options, parsed.debug, { loadedModule: loaded.module })
    } catch (error) {
        writeError(`Failed to start dev bot: ${maskText(describeError(error), configuredSecrets(loaded.options))}`)
        return 1
    }

    const state: DevRuntimeState = {
        bot: initialBot,
        loadedModule: loaded.module,
        botOptions: loaded.options,
        botExportKind: loaded.exportKind,
        mode: initialMode,
        persona: parsed.persona,
        stepSeq: 0,
        faultSeq: 0,
        turnSeq: 0,
        reloadCount: 0,
        lastReloadAt: null,
        lastReloadError: null,
        activeFault: undefined,
        replyRefs: new Map(),
        steps: [],
        failureCodes: [],
        seenFailures: 0,
        timeline: [],
        emittedDispatches: [],
        profilerTurns: [],
        routeTotals: new Map(),
        totalProfiledRequests: 0,
        totalProfilerWarnings: 0,
    }

    showSeededMessages(state)
    const sseClients = new Set<ServerResponse>()
    const shutdownController = new AbortController()
    let operationQueue: Promise<unknown> = Promise.resolve()

    const serialize = <T>(work: () => Promise<T>): Promise<T> => {
        const next = operationQueue.then(work, work)
        // allow-silent: Individual callers observe the returned promise while the queue stays live for later requests
        operationQueue = next.then(undefined, () => undefined)
        return next
    }

    const broadcast = (eventName: "update" | "reload"): void => {
        if (sseClients.size === 0) return
        const payload = JSON.stringify(buildSnapshot(resolvedEntry, state))
        const frame = `event: ${eventName}\ndata: ${payload}\n\n`
        for (const client of Array.from(sseClients)) {
            if (client.writableEnded || client.destroyed) {
                sseClients.delete(client)
                continue
            }
            try {
                client.write(frame)
            } catch {
                // allow-silent: Broken SSE clients are evicted immediately
                sseClients.delete(client)
            }
        }
    }

    using reloader = createBotReloader(resolvedEntry)
    const performReload = (fresh = false): Promise<{ readonly ok: boolean; readonly error?: string }> =>
        serialize(async () => {
            if (shutdownController.signal.aborted) return { ok: false, error: "Dev server is shutting down" }
            const secrets = configuredSecrets(state.botOptions)
            const reloaded = await reloader.reload()
            if (shutdownController.signal.aborted) return { ok: false, error: "Dev server is shutting down" }
            if ("error" in reloaded) {
                const maskedError = maskText(reloaded.error, secrets)
                state.lastReloadError = maskedError
                writeError(maskedError, reloaded.hint)
                broadcast("reload")
                return { ok: false, error: maskedError }
            }
            const nextMode = detectMode(resolvedEntry, parsed.mode, reloaded.options)
            const nextSecrets = configuredSecrets(reloaded.options)
            let nextBot: SimulateBotAdapter
            try {
                nextBot = await bootSessionBot(nextMode, reloaded.options, parsed.debug, {
                    loadedModule: reloaded.module,
                    ...(fresh ? {} : { preserved: state.bot }),
                })
            } catch (error) {
                if (shutdownController.signal.aborted) return { ok: false, error: "Dev server is shutting down" }
                const combinedSecrets = [...new Set([...secrets, ...nextSecrets])]
                const message = maskText(`Failed to reload bot: ${describeError(error)}`, combinedSecrets)
                state.lastReloadError = message
                writeError(message)
                broadcast("reload")
                return { ok: false, error: message }
            }
            if (shutdownController.signal.aborted) {
                await nextBot.shutdown().catch(() => {
                    // allow-silent: Teardown errors for a bot booted during shutdown do not rethrow
                })
                return { ok: false, error: "Dev server is shutting down" }
            }
            if (state.activeFault !== undefined) {
                state.activeFault.route.remove()
                state.activeFault = undefined
            }
            const previousBot = state.bot
            state.bot = nextBot
            state.loadedModule = reloaded.module
            state.botOptions = reloaded.options
            state.botExportKind = reloaded.exportKind
            state.mode = nextMode
            if (fresh) {
                state.timeline.length = 0
                state.replyRefs.clear()
                showSeededMessages(state)
            }
            state.seenFailures = 0
            state.reloadCount += 1
            state.lastReloadAt = new Date().toISOString()
            state.lastReloadError = null
            pushBounded(
                state.timeline,
                {
                    id: `reload-${state.reloadCount}`,
                    kind: "system",
                    author: "system",
                    persona: null,
                    channelId: null,
                    content: `Reloaded ${basename(resolvedEntry)} (#${state.reloadCount}, ${fresh ? "fresh world" : "world preserved"})`,
                    embeds: [],
                    timestamp: state.lastReloadAt,
                    turnRestCount: null,
                    turnWarnings: [],
                },
                maxTimelineEntries,
            )
            await previousBot.shutdown().catch(() => {
                // allow-silent: Previous bot teardown does not interrupt an active dev reload
            })
            const notice = `Reloaded ${basename(resolvedEntry)} (#${state.reloadCount}, ${fresh ? "fresh world" : "world preserved"})`
            output.write(`${plain ? notice : `${theme.success(theme.symbols.pass)} ${notice}`}\n`)
            broadcast("reload")
            return { ok: true }
        })

    const devToken = randomBytes(24).toString("hex")
    const html = renderDevHtml(basename(resolvedEntry), devToken)
    const urlHost = formatUrlHost(host)
    let allowedHosts: ReadonlySet<string> = new Set()
    let allowedOrigins: ReadonlySet<string> = new Set()

    const handlePostSay = async (parsedBody: Record<string, unknown>, response: ServerResponse): Promise<void> => {
        const content = parsedBody.content
        if (typeof content !== "string" || content.trim() === "") {
            sendErrorJson(
                response,
                400,
                "Message content must be a non-empty string",
                configuredSecrets(state.botOptions),
            )
            return
        }
        const rawPersona = parsedBody.persona
        const persona: TestPersonaName =
            typeof rawPersona === "string" && isTestPersonaName(rawPersona) ? rawPersona : state.persona
        try {
            const outcome = await serialize(async () => {
                const beforeReqs = state.bot.requests().length
                const stepVar = `step${++state.stepSeq}`
                const actor = state.bot.world.personas[persona]
                const secrets = configuredSecrets(state.botOptions)
                const maskedContent = maskText(content, secrets)
                const userEntry: DevTimelineEntry = {
                    id: `user-${stepVar}`,
                    kind: "user",
                    author: `@${actor.user.username} (${persona})`,
                    persona,
                    channelId: actor.channelId,
                    content: maskedContent,
                    embeds: [],
                    timestamp: new Date().toISOString(),
                    turnRestCount: null,
                    turnWarnings: [],
                }
                pushBounded(state.timeline, userEntry, maxTimelineEntries)
                let replies: readonly WireMessage[]
                try {
                    replies = await state.bot.say(content, persona)
                } catch (error) {
                    state.stepSeq--
                    const idx = state.timeline.lastIndexOf(userEntry)
                    if (idx !== -1) state.timeline.splice(idx, 1)
                    throw error
                }
                const profile = recordTurnProfile({
                    state,
                    trigger: maskedContent,
                    beforeRequestCount: beforeReqs,
                    output,
                    theme,
                    secrets,
                })
                pushBounded(
                    state.steps,
                    {
                        kind: "say",
                        stepVar,
                        persona,
                        content: maskedContent,
                        ...recordDevDelivery(state, stepVar, replies, profile),
                    },
                    maxRecordedSteps,
                )
                syncFailureCodes(state)
                broadcast("update")
                return { ok: true as const, profile, replyCount: replies.length }
            })
            sendJson(response, 200, JSON.stringify({ ...outcome, state: buildSnapshot(resolvedEntry, state) }))
        } catch (error) {
            sendErrorJson(response, 500, describeError(error), configuredSecrets(state.botOptions))
        }
    }

    const handlePostReact = async (parsedBody: Record<string, unknown>, response: ServerResponse): Promise<void> => {
        const messageId = parsedBody.messageId
        const emoji = parsedBody.emoji
        const action = parsedBody.action === "remove" ? "remove" : "add"
        if (typeof messageId !== "string" || messageId === "" || typeof emoji !== "string" || emoji === "") {
            sendErrorJson(response, 400, "Both messageId and emoji are required", configuredSecrets(state.botOptions))
            return
        }
        const rawPersona = parsedBody.persona
        const persona: TestPersonaName =
            typeof rawPersona === "string" && isTestPersonaName(rawPersona) ? rawPersona : state.persona
        try {
            const outcome = await serialize(async () => {
                const beforeReqs = state.bot.requests().length
                const stepVar = `step${++state.stepSeq}`
                const symbolic = state.replyRefs.get(messageId)
                const targetRecord: SimulateReactionTargetRecord =
                    symbolic !== undefined
                        ? { kind: "symbolic", stepVar: symbolic.stepVar, index: symbolic.index }
                        : { kind: "literal", messageId }
                let replies: readonly WireMessage[]
                try {
                    replies = await state.bot.react(messageId, emoji, { action, persona })
                } catch (error) {
                    state.stepSeq--
                    throw error
                }
                const secrets = configuredSecrets(state.botOptions)
                const profile = recordTurnProfile({
                    state,
                    trigger: `react ${emoji}`,
                    beforeRequestCount: beforeReqs,
                    output,
                    theme,
                    secrets,
                })
                pushBounded(
                    state.steps,
                    {
                        kind: "react",
                        stepVar,
                        persona,
                        target: targetRecord,
                        emoji,
                        action,
                        ...recordDevDelivery(state, stepVar, replies, profile),
                    },
                    maxRecordedSteps,
                )
                syncFailureCodes(state)
                broadcast("update")
                return { ok: true as const, profile }
            })
            sendJson(response, 200, JSON.stringify({ ...outcome, state: buildSnapshot(resolvedEntry, state) }))
        } catch (error) {
            sendErrorJson(response, 500, describeError(error), configuredSecrets(state.botOptions))
        }
    }

    const handlePostFault = async (parsedBody: Record<string, unknown>, response: ServerResponse): Promise<void> => {
        const action = typeof parsedBody.action === "string" ? parsedBody.action.trim() : ""
        const routeSuffix =
            typeof parsedBody.route === "string" && parsedBody.route.trim() !== "" ? ` ${parsedBody.route.trim()}` : ""
        const spec = parseFaultSpec(`${action}${routeSuffix}`)
        if (spec === undefined) {
            sendErrorJson(
                response,
                400,
                "Supported fault actions are 429, 403, <400-599> [METHOD /path], disconnect and clear",
                configuredSecrets(state.botOptions),
            )
            return
        }
        try {
            await serialize(async () => {
                if (spec.kind === "clear") {
                    const armed = checkActiveFault(state)
                    if (armed !== undefined) {
                        armed.route.remove()
                        state.activeFault = undefined
                        if (armed.routeVar !== undefined)
                            pushBounded(
                                state.steps,
                                { kind: "fault", fault: "clear", clearedRouteVar: armed.routeVar },
                                maxRecordedSteps,
                            )
                    }
                    broadcast("update")
                    return
                }
                if (spec.kind === "disconnect") {
                    const before = state.bot.counters()
                    await state.bot.disconnect()
                    const recovered = await waitForDisconnectRecovery(
                        state.bot,
                        before,
                        disconnectRecoveryTimeoutMs,
                        shutdownController.signal,
                    )
                    if (recovered) {
                        await state.bot.idle()
                        pushBounded(state.steps, { kind: "fault", fault: "disconnect" }, maxRecordedSteps)
                        pushBounded(
                            state.timeline,
                            {
                                id: `disconnect-${Date.now()}`,
                                kind: "system",
                                author: "system",
                                persona: null,
                                channelId: null,
                                content: "Simulated gateway disconnect and recovered",
                                embeds: [],
                                timestamp: new Date().toISOString(),
                                turnRestCount: null,
                                turnWarnings: [],
                            },
                            maxTimelineEntries,
                        )
                    }
                    syncFailureCodes(state)
                    broadcast("update")
                    return
                }
                const displaced = checkActiveFault(state)
                if (displaced !== undefined) {
                    displaced.route.remove()
                    state.activeFault = undefined
                    if (displaced.routeVar !== undefined)
                        pushBounded(
                            state.steps,
                            { kind: "fault", fault: "clear", clearedRouteVar: displaced.routeVar },
                            maxRecordedSteps,
                        )
                }
                const exportableDefault = spec.isDefaultRoute && (spec.status === 429 || spec.status === 403)
                const routeVar = `fault${++state.faultSeq}`
                const faultResponse = buildFaultResponse(spec.status)
                const label = spec.isDefaultRoute ? String(spec.status) : `${spec.status} (${spec.matcher})`
                const route = state.bot.rest.respondOnce(spec.matcher, () => {
                    if (state.activeFault?.route === route) state.activeFault = undefined
                    return faultResponse
                })
                state.activeFault = { status: spec.status, matcher: spec.matcher, label, route, routeVar }
                if (exportableDefault) {
                    pushBounded(
                        state.steps,
                        { kind: "fault", fault: spec.status === 429 ? "429" : "403", routeVar },
                        maxRecordedSteps,
                    )
                } else {
                    pushBounded(
                        state.steps,
                        { kind: "fault", fault: "http", status: spec.status, matcher: spec.matcher, routeVar },
                        maxRecordedSteps,
                    )
                }
                broadcast("update")
            })
            sendJson(response, 200, JSON.stringify({ ok: true, state: buildSnapshot(resolvedEntry, state) }))
        } catch (error) {
            sendErrorJson(response, 500, describeError(error), configuredSecrets(state.botOptions))
        }
    }

    const handlePostClock = async (parsedBody: Record<string, unknown>, response: ServerResponse): Promise<void> => {
        const rawMs =
            typeof parsedBody.ms === "number" && Number.isFinite(parsedBody.ms)
                ? Math.floor(parsedBody.ms)
                : typeof parsedBody.duration === "string"
                  ? parseDurationMs(parsedBody.duration)
                  : undefined
        if (rawMs === undefined || rawMs < 1 || rawMs > maxClockJumpMs) {
            sendErrorJson(
                response,
                400,
                `Pass a positive duration from 1 ms up to ${formatDurationMs(maxClockJumpMs)}, such as +30s or +5m`,
                configuredSecrets(state.botOptions),
            )
            return
        }
        const ms = rawMs
        try {
            const outcome = await serialize(async () => {
                const beforeReqs = state.bot.requests().length
                const stepVar = `clock${++state.stepSeq}`
                let replies: readonly WireMessage[]
                try {
                    replies = await state.bot.advance(ms)
                } catch (error) {
                    state.stepSeq--
                    throw error
                }
                const secrets = configuredSecrets(state.botOptions)
                const profile = recordTurnProfile({
                    state,
                    trigger: `clock +${formatDurationMs(ms)}`,
                    beforeRequestCount: beforeReqs,
                    output,
                    theme,
                    secrets,
                })
                pushBounded(
                    state.timeline,
                    {
                        id: `clock-${Date.now()}`,
                        kind: "system",
                        author: "system",
                        persona: null,
                        channelId: null,
                        content: `Advanced simulated clock by +${formatDurationMs(ms)} (total +${formatDurationMs(state.bot.clockOffsetMs())})`,
                        embeds: [],
                        timestamp: new Date().toISOString(),
                        turnRestCount: replies.length === 0 && profile.totalRequests > 0 ? profile.totalRequests : null,
                        turnWarnings: replies.length === 0 ? profile.warnings : [],
                    },
                    maxTimelineEntries,
                )
                pushBounded(
                    state.steps,
                    {
                        kind: "clock",
                        stepVar,
                        ms,
                        ...recordDevDelivery(state, stepVar, replies, profile),
                    },
                    maxRecordedSteps,
                )
                syncFailureCodes(state)
                broadcast("update")
                return { ok: true as const, advancedMs: ms, profile }
            })
            sendJson(response, 200, JSON.stringify({ ...outcome, state: buildSnapshot(resolvedEntry, state) }))
        } catch (error) {
            sendErrorJson(response, 500, describeError(error), configuredSecrets(state.botOptions))
        }
    }

    const handlePostEmit = async (parsedBody: Record<string, unknown>, response: ServerResponse): Promise<void> => {
        const dispatchType = parsedBody.type
        if (typeof dispatchType !== "string" || dispatchType.trim() === "") {
            sendErrorJson(
                response,
                400,
                "Dispatch type must be a non-empty string",
                configuredSecrets(state.botOptions),
            )
            return
        }
        const dispatchPayload = parsedBody.payload ?? {}
        try {
            const outcome = await serialize(async () => {
                const beforeReqs = state.bot.requests().length
                const stepVar = `step${++state.stepSeq}`
                let replies: readonly WireMessage[]
                try {
                    replies = await state.bot.emit(dispatchType, dispatchPayload)
                } catch (error) {
                    state.stepSeq--
                    throw error
                }
                const secrets = configuredSecrets(state.botOptions)
                const profile = recordTurnProfile({
                    state,
                    trigger: `emit ${dispatchType}`,
                    beforeRequestCount: beforeReqs,
                    output,
                    theme,
                    secrets,
                })
                pushBounded(
                    state.emittedDispatches,
                    {
                        kind: "dispatch",
                        label: maskText(dispatchType, secrets),
                        payloadPreview: maskPayload(dispatchPayload, secrets),
                        timestamp: new Date().toISOString(),
                    },
                    maxEmittedDispatches,
                )
                pushBounded(
                    state.steps,
                    {
                        kind: "emit",
                        stepVar,
                        type: dispatchType,
                        payload: maskExportValue(dispatchPayload, secrets),
                        ...recordDevDelivery(state, stepVar, replies, profile),
                    },
                    maxRecordedSteps,
                )
                syncFailureCodes(state)
                broadcast("update")
                return { ok: true as const, profile }
            })
            sendJson(response, 200, JSON.stringify({ ...outcome, state: buildSnapshot(resolvedEntry, state) }))
        } catch (error) {
            sendErrorJson(response, 500, describeError(error), configuredSecrets(state.botOptions))
        }
    }

    const handlePostReset = async (response: ServerResponse): Promise<void> => {
        try {
            const aborted = await serialize(async () => {
                if (shutdownController.signal.aborted) return true
                if (state.activeFault !== undefined) {
                    state.activeFault.route.remove()
                    state.activeFault = undefined
                }
                const nextBot = await bootSessionBot(state.mode, state.botOptions, parsed.debug, {
                    loadedModule: state.loadedModule,
                })
                if (shutdownController.signal.aborted) {
                    await nextBot.shutdown().catch(() => {
                        // allow-silent: Teardown errors for a bot booted during shutdown do not rethrow
                    })
                    return true
                }
                const previousBot = state.bot
                state.bot = nextBot
                state.stepSeq = 0
                state.faultSeq = 0
                state.turnSeq = 0
                state.seenFailures = 0
                state.lastReloadError = null
                state.replyRefs.clear()
                state.steps.length = 0
                state.failureCodes.length = 0
                state.timeline.length = 0
                showSeededMessages(state)
                state.emittedDispatches.length = 0
                state.profilerTurns.length = 0
                state.routeTotals.clear()
                state.totalProfiledRequests = 0
                state.totalProfilerWarnings = 0
                await previousBot.shutdown().catch(() => {
                    // allow-silent: Previous bot teardown does not interrupt dev reset
                })
                broadcast("update")
                return false
            })
            if (aborted) {
                sendErrorJson(response, 503, "Dev server is shutting down", configuredSecrets(state.botOptions))
                return
            }
            sendJson(response, 200, JSON.stringify({ ok: true, state: buildSnapshot(resolvedEntry, state) }))
        } catch (error) {
            sendErrorJson(response, 500, describeError(error), configuredSecrets(state.botOptions))
        }
    }

    const enforceSameOrigin = (request: IncomingMessage, response: ServerResponse): boolean => {
        const rawOrigin = request.headers.origin
        if (rawOrigin !== undefined) {
            if (typeof rawOrigin !== "string" || !allowedOrigins.has(rawOrigin.trim().toLowerCase())) {
                sendErrorJson(response, 403, "Forbidden Origin header", configuredSecrets(state.botOptions))
                return false
            }
        }
        const rawFetchSite = request.headers["sec-fetch-site"]
        if (rawFetchSite !== undefined) {
            const normalizedSite = typeof rawFetchSite === "string" ? rawFetchSite.trim().toLowerCase() : ""
            if (normalizedSite !== "same-origin" && normalizedSite !== "none") {
                sendErrorJson(response, 403, "Forbidden cross-site request", configuredSecrets(state.botOptions))
                return false
            }
        }
        return true
    }

    const handleGetRequest = (pathname: string, request: IncomingMessage, response: ServerResponse): boolean => {
        if (pathname === "/") {
            response.writeHead(200, {
                ...devSecurityHeaders,
                "content-type": "text/html; charset=utf-8",
                "cache-control": "no-store",
            })
            response.end(html)
            return true
        }
        if (pathname === "/api/state") {
            if (!enforceSameOrigin(request, response)) return true
            sendJson(response, 200, JSON.stringify(buildSnapshot(resolvedEntry, state)))
            return true
        }
        if (pathname === "/api/events") {
            if (!enforceSameOrigin(request, response)) return true
            if (sseClients.size >= maxSseClients) {
                sendErrorJson(response, 503, "Too many active dev event streams", configuredSecrets(state.botOptions))
                return true
            }
            response.writeHead(200, {
                ...devSecurityHeaders,
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-cache, no-transform",
                connection: "keep-alive",
            })
            sseClients.add(response)
            response.write(`event: snapshot\ndata: ${JSON.stringify(buildSnapshot(resolvedEntry, state))}\n\n`)
            request.once("close", () => {
                sseClients.delete(response)
            })
            return true
        }
        if (pathname === "/api/export") {
            if (!enforceSameOrigin(request, response)) return true
            const entryExt = extname(resolvedEntry).toLowerCase()
            const stem = basename(resolvedEntry, extname(resolvedEntry))
            const botImportPath = relativeBotImportPath(resolvedEntry)
            const syntax = inferSimulateExportSyntax(botImportPath)
            const exportExt = syntax === "js" ? (entryExt === ".js" ? ".js" : ".mjs") : ".ts"
            const filename = `${stem}.session.test${exportExt}`
            const source = generateSimulateTest({
                mode: state.mode,
                botImportPath,
                botExportKind: state.botExportKind,
                fixtures: state.bot.fixtures,
                steps: state.steps,
                failureCodes: state.failureCodes,
                testingImportSpecifier: environment.testingImportSpecifier,
                syntax,
            })
            sendJson(response, 200, JSON.stringify({ filename, source }))
            return true
        }
        return false
    }

    const readParsedJsonObject = async (
        request: IncomingMessage,
        response: ServerResponse,
    ): Promise<Record<string, unknown> | undefined> => {
        const secrets = configuredSecrets(state.botOptions)
        const rawBody = await readJsonBody(request)
        if (!rawBody.ok) {
            if (rawBody.status === 413) {
                response.writeHead(413, {
                    ...devSecurityHeaders,
                    "content-type": "application/json; charset=utf-8",
                    "cache-control": "no-store",
                    connection: "close",
                })
                response.once("finish", () => {
                    request.destroy()
                })
                const body: { readonly ok: false; readonly error: string } = {
                    ok: false,
                    error: maskText(rawBody.error, secrets),
                }
                response.end(JSON.stringify(body))
                return undefined
            }
            sendErrorJson(response, rawBody.status, rawBody.error, secrets)
            return undefined
        }
        try {
            const decoded: unknown = rawBody.body.trim() === "" ? {} : JSON.parse(rawBody.body)
            if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
                sendErrorJson(response, 400, "JSON body must be an object", secrets)
                return undefined
            }
            return decoded as Record<string, unknown>
        } catch {
            // allow-silent: Malformed JSON body returns HTTP 400 cleanly
            sendErrorJson(response, 400, "Invalid JSON request body", secrets)
            return undefined
        }
    }

    const handleApiRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
        const secrets = configuredSecrets(state.botOptions)
        if (countRawHeader(request.rawHeaders, "host") !== 1) {
            sendErrorJson(response, 400, "Request must include exactly one Host header", secrets)
            return
        }
        const rawHost = request.headers.host
        if (typeof rawHost !== "string" || !allowedHosts.has(rawHost.trim().toLowerCase())) {
            sendErrorJson(response, 403, "Forbidden Host header", secrets)
            return
        }
        let url: URL
        try {
            url = new URL(request.url ?? "/", `http://${urlHost}`)
        } catch {
            // allow-silent: Malformed request URLs return HTTP 400 cleanly
            sendErrorJson(response, 400, "Malformed request URL", secrets)
            return
        }
        const method = (request.method ?? "GET").toUpperCase()
        if (method === "GET" && handleGetRequest(url.pathname, request, response)) return
        if (method !== "POST") {
            sendErrorJson(response, 404, "Endpoint not found", secrets)
            return
        }

        const rawContentType = request.headers["content-type"]
        if (typeof rawContentType !== "string" || !/^application\/json(?:\s*;|$)/i.test(rawContentType.trim())) {
            sendErrorJson(response, 415, "Content-Type must be application/json", secrets)
            return
        }
        if (!enforceSameOrigin(request, response)) return
        const rawToken = request.headers[devTokenHeader]
        if (typeof rawToken !== "string" || !tokensMatch(rawToken, devToken)) {
            sendErrorJson(response, 403, "Missing or invalid dev session token", secrets)
            return
        }

        const parsedBody = await readParsedJsonObject(request, response)
        if (parsedBody === undefined) return

        if (url.pathname === "/api/persona") {
            const candidate = parsedBody.persona
            if (typeof candidate !== "string" || !isTestPersonaName(candidate)) {
                sendErrorJson(response, 400, "Supported personas are owner, moderator, member and dm", secrets)
                return
            }
            state.persona = candidate
            broadcast("update")
            sendJson(response, 200, JSON.stringify({ ok: true, state: buildSnapshot(resolvedEntry, state) }))
            return
        }
        if (url.pathname === "/api/say") return handlePostSay(parsedBody, response)
        if (url.pathname === "/api/react") return handlePostReact(parsedBody, response)
        if (url.pathname === "/api/fault") return handlePostFault(parsedBody, response)
        if (url.pathname === "/api/clock") return handlePostClock(parsedBody, response)
        if (url.pathname === "/api/emit") return handlePostEmit(parsedBody, response)
        if (url.pathname === "/api/reload") {
            const result = await performReload(parsedBody.fresh === true)
            sendJson(
                response,
                result.ok ? 200 : 500,
                JSON.stringify({ ...result, state: buildSnapshot(resolvedEntry, state) }),
            )
            return
        }
        if (url.pathname === "/api/reset") return handlePostReset(response)
        sendErrorJson(response, 404, "Endpoint not found", secrets)
    }

    const server: Server = createServer((request, response) => {
        void handleApiRequest(request, response).catch((error: unknown) => {
            if (!response.headersSent)
                sendErrorJson(response, 500, describeError(error), configuredSecrets(state.botOptions))
            else response.end()
        })
    })

    let listenPort: number
    try {
        listenPort = await new Promise<number>((resolvePort, rejectPort) => {
            server.once("error", rejectPort)
            server.listen(parsed.port, host, () => {
                server.off("error", rejectPort)
                const address = server.address()
                resolvePort(typeof address === "object" && address !== null ? address.port : parsed.port)
            })
        })
    } catch (error) {
        await state.bot.shutdown().catch(() => {
            // allow-silent: Startup bind error is reported to the caller
        })
        writeError(
            `Failed to start local dev server on http://${urlHost}:${parsed.port}: ${maskText(describeError(error), configuredSecrets(state.botOptions))}`,
        )
        return 1
    }

    allowedHosts = buildAllowedHosts(host, listenPort)
    allowedOrigins = buildAllowedOrigins(allowedHosts)
    const serverUrl = `http://${urlHost}:${listenPort}`
    const watchDir = dirname(resolvedEntry)
    let debounceTimer: ReturnType<typeof setTimeout> | undefined
    const watcher = createDirectoryWatcher(watchDir, () => {
        if (shutdownController.signal.aborted) return
        if (debounceTimer !== undefined) clearTimeout(debounceTimer)
        debounceTimer = setTimeout(() => {
            debounceTimer = undefined
            if (!shutdownController.signal.aborted) void performReload(false)
        }, watchDebounceMs)
    })
    watcher?.on("error", () => {
        // allow-silent: Ignore transient filesystem watcher errors
    })

    const keepaliveTimer = setInterval(() => {
        for (const client of Array.from(sseClients)) {
            if (client.writableEnded || client.destroyed) {
                sseClients.delete(client)
                continue
            }
            try {
                client.write(": keepalive\n\n")
            } catch {
                // allow-silent: Disconnected SSE clients are removed cleanly
                sseClients.delete(client)
            }
        }
    }, 25_000)
    keepaliveTimer.unref()

    let closedPromise: Promise<void> | undefined
    let resolveDone!: () => void
    const done = new Promise<void>((resolvePromise) => {
        resolveDone = resolvePromise
    })

    const close = (): Promise<void> => {
        closedPromise ??= (async () => {
            shutdownController.abort()
            if (debounceTimer !== undefined) {
                clearTimeout(debounceTimer)
                debounceTimer = undefined
            }
            clearInterval(keepaliveTimer)
            watcher?.close()
            for (const client of sseClients) client.end()
            sseClients.clear()
            await new Promise<void>((resolveClose) => {
                server.close(() => resolveClose())
                server.closeAllConnections?.()
            })
            let pendingQueue: Promise<unknown>
            do {
                pendingQueue = operationQueue
                await pendingQueue
            } while (operationQueue !== pendingQueue)
            if (state.activeFault !== undefined) {
                state.activeFault.route.remove()
                state.activeFault = undefined
            }
            await state.bot.shutdown().catch(() => {
                // allow-silent: Teardown errors do not override clean dev server shutdown
            })
            resolveDone()
        })()
        return closedPromise
    }

    const onSignal = () => {
        void close()
    }
    process.on("SIGINT", onSignal)
    process.on("SIGTERM", onSignal)
    if (environment.signal !== undefined) {
        if (environment.signal.aborted) void close()
        else environment.signal.addEventListener("abort", onSignal, { once: true })
    }

    if (!plain) {
        const banner = theme.renderBanner({
            subtitle: `Local bot playground (${state.mode} mode)`,
            detail: serverUrl,
            hint: `Watching ${watchDir}`,
        })
        if (banner) output.write(`${banner}\n`)
    }
    output.write(
        `Fluxerly dev server listening at ${plain ? serverUrl : theme.cyan(serverUrl)} (${state.mode} mode, guild: ${state.bot.world.guild.name})\n`,
    )
    output.write(
        `Watching ${watchDir} for changes to ${basename(resolvedEntry)} and local helpers. Press Ctrl+C to stop\n`,
    )

    if (!parsed.noOpen) {
        if (environment.openBrowser !== undefined) environment.openBrowser(serverUrl)
        else if (output.isTTY === true) openUrlInBrowser(serverUrl, platform)
    }

    environment.onReady?.({
        host,
        port: listenPort,
        url: serverUrl,
        token: devToken,
        close,
        reload: performReload,
    })

    try {
        await done
        return 0
    } finally {
        process.off("SIGINT", onSignal)
        process.off("SIGTERM", onSignal)
        environment.signal?.removeEventListener("abort", onSignal)
        await close()
    }
}
