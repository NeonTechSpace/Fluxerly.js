/**
 * Runs `fluxerly dev [entry]`: Starts a zero-dependency local visual playground on 127.0.0.1 with hot reload,
 * persona switching, fault injection, simulated clock controls, live REST/Gateway/Logs inspection, 1-click node:test
 * export and a built-in REST cost profiler
 */
import { spawn } from "node:child_process"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { realpathSync, statSync, watch, type FSWatcher } from "node:fs"
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path"
import { clearInterval, clearTimeout, setInterval, setTimeout } from "node:timers"
import { isDeepStrictEqual } from "node:util"
import { Permissions } from "#sdk/guilds"
import { permissionBits } from "#sdk/helpers"
import { describeError } from "#sdk/error-tools"
import type { LogRecord } from "#sdk/logging"
import { isHelpFlag, readOptionValue, splitOption } from "./cli-args.js"
import { endWithSignal, onStopSignals, settlesWithin, slowStopNoticeMs, stopGraceMs } from "./cli-exit.js"
import { createCliErrorWriter, createCliTheme, type CliStreamLike, type CliTheme } from "./cli-theme.js"
import { devTokenHeader, renderDevHtml } from "./dev-html.js"
import {
    normalizeRestRoute,
    profileRestTurn,
    stableQueryKey,
    type RestCostWarning,
    type RestTurnProfile,
} from "./rest-profile.js"
import { maskDetails, maskPayload, maskText } from "./masking.js"
import {
    bootSessionBot,
    createBotReloader,
    detectMode,
    formatDurationMs,
    formatLogDetails,
    simulationChannels,
    maxClockJumpMs,
    parseDurationMs,
    parseFaultSpec,
    parseModeOption,
    resolveEntryFile,
    waitForDisconnectRecovery,
    buildFaultResponse,
    type LoadedBotModule,
    type SimulateBotAdapter,
    type SimulateModeOption,
} from "./simulate-command.js"
import {
    generateSimulateTest,
    inferSimulateExportSyntax,
    relativeBotImportPath,
    recordedRequests,
    recordedEffects,
    recordedChannelRef,
    type SimulateBotExportKind,
    type SimulateMode,
    type SimulateReactionTargetRecord,
    type SimulateRecordedStep,
} from "./simulate-export.js"
import type { WireMessage } from "./testing/fixtures.js"
import type { TestPersonaName, TestRequest, TestWorld } from "./testing/types.js"
import {
    computeWorldMemberPermissions,
    hasAllPermissions,
    isWorldPersonaTimedOut,
} from "./testing/world-permissions.js"
import { replayReferences, type ReplayReference } from "./replay-references.js"
import { SimulationReport } from "./simulate-report.js"
import { simulationCanView, simulationPermissions } from "./simulation-world.js"
import { isTestPersonaName } from "./testing/world.js"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "./transport/coordinator-server.js"

export { normalizeRestRoute, profileRestTurn, type RestTurnProfile } from "./rest-profile.js"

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
const watchedExtensions = new Set([".ts", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"])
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
    readonly mine: boolean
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
    readonly poll?: {
        readonly question: string
        readonly closed: boolean
        readonly answers: readonly { readonly text: string; readonly count: number | null }[]
    }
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
    readonly responseStatus: number | null
    readonly outcome: string | null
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

export interface DevStateSnapshot {
    readonly entry: string
    readonly entryName: string
    readonly mode: SimulateMode
    readonly botState: string
    readonly persona: string
    readonly channelId: string | null
    readonly canSend: boolean
    readonly canAddReaction: boolean
    readonly canRemoveReaction: boolean
    readonly replyChannels: readonly string[]
    readonly personas: readonly {
        readonly name: string
        readonly roles: readonly string[]
        readonly canView: boolean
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
        readonly botPermissions: readonly string[]
        readonly permissionsSource: string
        readonly permissionsEnforced: boolean
        readonly permissionsComplete: boolean
        readonly warnings: readonly string[]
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
        responseStatus: request.responseStatus ?? null,
        outcome: request.outcome ?? null,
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
    readonly timestamp: string
    readonly turnRestCount: number | null
    readonly turnWarnings: readonly RestCostWarning[]
}

interface DevRuntimeState {
    bot: SimulateBotAdapter
    report: SimulationReport
    references: ReplayReference[]
    priorRequests: DevRequestView[]
    replyChannels: readonly string[]
    loadedModule: Record<string, unknown>
    botOptions: Readonly<Record<string, unknown>>
    botExportKind: SimulateBotExportKind
    mode: SimulateMode
    persona: string
    channelId: string | undefined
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
    readonly failureStatuses: (number | null)[]
    seenFailures: number
    readonly timeline: DevTimelineEntry[]
    historySecrets: readonly string[]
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
    for (let index = 0; index < replies.length; index++) {
        const reply = replies[index]!
        if (stepVar) setBoundedMap(state.replyRefs, reply.id, { stepVar, index }, maxReplyRefs)
        pushBounded(
            state.timeline,
            {
                id: reply.id,
                kind: "bot",
                author: maskText(`@${state.bot.world.botUser.username}`, state.historySecrets),
                persona: null,
                channelId: reply.channel_id,
                content: "",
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
    const shown = new Set(state.timeline.map((entry) => entry.id))
    const seeded = [...world.messages.values()].filter(
        (message) => message.author.id === world.botUser.id && !shown.has(message.id),
    )
    recordBotReplies(state, seeded.slice(-maxTimelineEntries))
}

function recordDevDelivery(
    state: DevRuntimeState,
    stepVar: string,
    replies: readonly WireMessage[],
    profile: RestTurnProfile,
) {
    const requests = state.bot.requests()
    const recent = requests.slice(requests.length - profile.totalRequests)
    const { attempts, roleRequests } = recordedRequests(recent)
    const effects = recordedEffects(state.bot.world, recent, replies, {
        previousRequests: state.references,
        secrets: state.historySecrets,
    })
    state.references.push(...replayReferences(recent))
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
                timestamp: new Date().toISOString(),
                turnRestCount: null,
                turnWarnings: [],
            },
            maxTimelineEntries,
        )
    }
    recordBotReplies(state, replies, stepVar, profile)
    state.replyChannels = [
        ...new Set(
            replies.filter((message) => state.bot.world.messages.has(message.id)).map((message) => message.channel_id),
        ),
    ]
    return {
        attempts,
        roleRequests,
        replies: replies.map((reply) => maskText(reply.content, state.historySecrets)),
        effects,
    }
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
    for (const record of fresh) {
        pushBounded(state.failureCodes, record.code, maxFailureCodes)
        const status = record.error?.details?.status
        pushBounded(state.failureStatuses, typeof status === "number" ? status : null, maxFailureCodes)
    }
    return fresh
}

// Only the live chat follows edits and deletes. The immutable recording retains deliveries for replay.
function chatMessages(state: DevRuntimeState, channelId: string | null): DevTimelineMessage[] {
    const { world } = state.bot
    const secrets = state.historySecrets
    const userId = world.personas[state.persona]!.user.id
    const messages: DevTimelineMessage[] = []
    for (let i = state.timeline.length - 1; i >= 0 && messages.length < 150; i--) {
        const entry = state.timeline[i]!
        if (entry.kind === "system") {
            messages.push({ ...entry, reactions: [], embeds: [] })
            continue
        }
        const current = world.messages.get(entry.id)
        if (!current || current.channel_id !== channelId) continue
        const poll = current.poll
        const counts = poll?.results?.answer_counts
        messages.push({
            ...entry,
            channelId,
            content: maskText(current.content, secrets),
            embeds: current.embeds.map((item) => asEmbedView(item, secrets)),
            ...(poll
                ? {
                      poll: {
                          question: maskText(poll.question.text, secrets),
                          closed: poll.results?.is_finalized === true,
                          answers: poll.answers.map((answer) => ({
                              text: maskText(answer.poll_media.text, secrets),
                              count: counts ? (counts.find((item) => item.id === answer.answer_id)?.count ?? 0) : null,
                          })),
                      },
                  }
                : {}),
            reactions: world.reactions(entry.id).map((reaction) => ({
                emoji: maskText(reaction.emoji, secrets),
                count: reaction.count,
                byBot: reaction.byBot,
                mine: reaction.userIds.includes(userId),
                userIds: [...reaction.userIds],
            })),
        })
    }
    return messages.reverse()
}

function selectedChannel(
    world: TestWorld,
    persona: string,
    selected: string | undefined,
    channels = simulationChannels(world, persona),
): string | null {
    if (selected && channels.some((channel) => channel.id === selected)) return selected
    const home = world.personas[persona]!.channelId
    return channels.find((channel) => channel.id === home)?.id ?? channels[0]?.id ?? null
}

function botPermissions(world: TestWorld, channelId: string | null, guildId: string) {
    if (channelId && world.dmChannels.has(channelId)) return []
    const guild = world.getGuild(guildId)
    if (!guild) return []
    const channel = channelId ? guild.channels.get(channelId) : undefined
    const member = guild.members.get(world.botUser.id)
    if (!member) return []
    const bits = computeWorldMemberPermissions({
        guild: guild.guild,
        member,
        roles: guild.roles,
        ...(channel ? { channel } : {}),
    })
    return permissionBits.inspect(bits).names
}

function actorPermissions(bot: SimulateBotAdapter, persona: string, channelId: string | null) {
    const now = bot.clockOffsetMs() + (bot.clockMode === "manual" ? 0 : Date.now())
    const bits =
        channelId !== null && !isWorldPersonaTimedOut(bot.world, persona, now)
            ? bot.world.permissionsFor(persona, channelId)
            : 0n
    const history = Permissions.ViewChannel | Permissions.ReadMessageHistory
    return {
        canSend: hasAllPermissions(bits, Permissions.ViewChannel | Permissions.SendMessages),
        canAddReaction: hasAllPermissions(bits, history | Permissions.AddReactions),
        canRemoveReaction: hasAllPermissions(bits, history),
    }
}

function recentRequests(state: DevRuntimeState) {
    const current = state.bot.requests().slice(-150)
    const previous = state.priorRequests.slice(Math.max(0, state.priorRequests.length + current.length - 150))
    return [
        ...previous,
        ...current.map((request, index) => asRequestView(request, previous.length + index + 1, state.historySecrets)),
    ]
}

function buildSnapshot(entryPath: string, state: DevRuntimeState): DevStateSnapshot {
    const { world } = state.bot
    const fault = checkActiveFault(state)
    const offset = state.bot.clockOffsetMs()
    const secrets = state.historySecrets
    const commands: DevGatewayView[] = state.bot.commands().map((command) => ({
        kind: "command",
        label: `OP ${command.op}${command.shardId === null ? "" : ` (shard ${command.shardId})`}`,
        payloadPreview: maskPayload(command.d, secrets),
        timestamp: "",
    }))
    const gateway: DevGatewayView[] = [...commands, ...state.emittedDispatches].slice(-120)
    // An application onError callback consumes reports before they reach TestBot.failures().
    const handled = state.report.failures.slice(-100).map((failure): DevLogView => ({
        code: failure.code,
        category: "application",
        level: "error",
        time: "",
        message: failure.message,
        details: [failure.errorCode, failure.status?.toString()].filter((item): item is string => !!item),
    }))
    const guild = world.getGuild(world.personas[state.persona]!.guildId ?? world.guild.id) ?? world
    const channels = simulationChannels(world, state.persona)
    const channelId = selectedChannel(world, state.persona, state.channelId, channels)
    const messages = chatMessages(state, channelId)
    const mask = (text: string) => maskText(text, state.historySecrets)
    const routeTotals = [...state.routeTotals.entries()]
        .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
        .map(([route, count]) => ({ route, count }))
    return {
        entry: entryPath,
        entryName: basename(entryPath),
        mode: state.mode,
        botState: state.bot.state(),
        persona: state.persona,
        channelId,
        ...actorPermissions(state.bot, state.persona, channelId),
        replyChannels: channels
            .filter((c) => c.id !== channelId && state.replyChannels.includes(c.id))
            .map((c) => c.id),
        personas: Object.entries(world.personas).map(([name, persona]) => {
            const home = persona.guildId ? world.getGuild(persona.guildId) : undefined
            const member = home?.members.get(persona.user.id)
            return {
                name,
                username: mask(persona.user.username),
                scope: persona.guildId === undefined ? "Direct messages" : mask(home?.guild.name ?? persona.guildId),
                roles: (member?.roles ?? []).map((roleId) => mask(home?.roles.get(roleId)?.name ?? roleId)),
                canView: channelId !== null && simulationCanView(world, name, channelId),
            }
        }),
        world: {
            guildName: mask(guild.guild.name),
            guildId: guild.guild.id,
            botUsername: mask(world.botUser.username),
            botId: world.botUser.id,
            channels: channels.map(({ id, name }) => ({ id, name: mask(name) })),
            dmChannelId: world.dmChannel.id,
            roles: [...guild.roles.values()].map((role) => mask(role.name)),
            botPermissions: botPermissions(world, channelId, guild.guild.id),
            permissionsSource: state.bot.permissions.source,
            permissionsEnforced: state.bot.permissions.enforced,
            permissionsComplete: state.bot.permissions.complete,
            warnings: [
                ...state.bot.permissions.warnings.map(mask),
                ...world
                    .capabilityViolations()
                    .slice(-10)
                    .map((v) => mask(`${v.method} ${v.path} needs ${v.missingPermissions.join(", ")}`)),
            ],
            messageCount: world.messages.size,
        },
        activeFault: fault?.label ?? null,
        clockOffsetMs: offset,
        clockOffsetLabel: `+${formatDurationMs(offset)}`,
        reloadCount: state.reloadCount,
        lastReloadAt: state.lastReloadAt,
        lastReloadError: state.lastReloadError,
        messages,
        requests: recentRequests(state),
        gateway,
        logs: state.bot
            .logs()
            .slice(-150)
            .map((record) => asLogView(record, secrets)),
        failures: [
            ...state.bot
                .failures()
                .slice(-100)
                .map((record) => asLogView(record, secrets)),
            ...handled,
        ],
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

// Native watch notifications may arrive after an explicit Reload already loaded the same edit.
function fileRevision(file: string) {
    try {
        const stat = statSync(file, { bigint: true, throwIfNoEntry: false })
        return stat ? `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}` : "missing"
    } catch {
        // allow-silent: A temporarily inaccessible file should still trigger a reload
        return undefined
    }
}

function createDirectoryWatcher(dir: string, onChange: (filename: string) => void): FSWatcher | undefined {
    const listener = (_event: string, filename: string | Buffer | null) => {
        if (filename === null) return
        const text = typeof filename === "string" ? filename : filename.toString("utf8")
        if (shouldReloadForFile(text)) onChange(text)
    }
    try {
        return watch(dir, listener)
    } catch {
        // allow-silent: Manual Reload remains available on filesystems without watch support
        return undefined
    }
}

function needsFreshWorld(
    state: DevRuntimeState,
    { module: loaded, options }: LoadedBotModule,
    entry: string,
    project: string,
) {
    const before = state.loadedModule.simulateWorld ?? state.botOptions.world
    const after = loaded.simulateWorld ?? options.world
    // Factories can close over imported values. Reset can always rebuild one from the latest files.
    const comparable = (value: unknown) => (typeof value === "function" ? String(value) : value)
    if (
        !isDeepStrictEqual(comparable(before), comparable(after)) ||
        comparable(state.loadedModule.configureSimulate) !== comparable(loaded.configureSimulate)
    )
        return true
    if (state.bot.permissions.source === "world") return false
    const next = simulationPermissions(entry, project)
    return state.bot.permissions.bits !== next.bits || state.bot.permissions.source !== next.source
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

    const watchedFiles = new Map([[resolvedEntry, fileRevision(resolvedEntry)]])
    const watchers = new Map<string, FSWatcher>()
    let watching = false
    let debounceTimer: ReturnType<typeof setTimeout> | undefined
    // Node reports loaded files by their real path, also when the project was opened through a linked folder
    const realDir = realpathSync(targetDir)
    const trackFile = (file: string) => {
        const path = relative(realDir, file)
        if (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path) || !shouldReloadForFile(path)) return
        if (!watchedFiles.has(file)) watchedFiles.set(file, fileRevision(file))
        if (watching) watchDirectory(dirname(file))
    }
    using reloader = createBotReloader(resolvedEntry, trackFile, targetDir)
    const loaded = await reloader.reload()
    if ("error" in loaded) {
        writeError(loaded.error, loaded.hint)
        return 1
    }

    const initialMode = detectMode(resolvedEntry, parsed.mode, loaded.options)
    const report = new SimulationReport()
    report.setBot(initialMode, loaded.options)
    let initialBot: SimulateBotAdapter
    try {
        initialBot = await bootSessionBot(initialMode, loaded.options, parsed.debug, {
            loadedModule: loaded.module,
            report,
            entryPath: resolvedEntry,
            targetDir,
        })
    } catch (error) {
        writeError(`Failed to start dev bot: ${maskText(describeError(error), configuredSecrets(loaded.options))}`)
        return 1
    }

    const state: DevRuntimeState = {
        bot: initialBot,
        report,
        references: replayReferences(initialBot.requests()),
        priorRequests: [],
        replyChannels: [],
        loadedModule: loaded.module,
        botOptions: loaded.options,
        botExportKind: loaded.exportKind,
        mode: initialMode,
        persona: parsed.persona,
        channelId: undefined,
        historySecrets: configuredSecrets(loaded.options),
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
        failureStatuses: [],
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

    const broadcast = (eventName: "update" | "reload", snapshot?: DevStateSnapshot): void => {
        if (sseClients.size === 0) return
        const payload = JSON.stringify(snapshot ?? buildSnapshot(resolvedEntry, state))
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

    // Publish and return the same completed turn before another queued action can change the world.
    const publishSnapshot = () => {
        const snapshot = buildSnapshot(resolvedEntry, state)
        broadcast("update", snapshot)
        return snapshot
    }

    const performReload = (reset = false): Promise<{ readonly ok: boolean; readonly error?: string }> => {
        if (debounceTimer !== undefined) clearTimeout(debounceTimer)
        debounceTimer = undefined
        return serialize(async () => {
            if (shutdownController.signal.aborted) return { ok: false, error: "Dev server is shutting down" }
            const secrets = configuredSecrets(state.botOptions)
            for (const file of watchedFiles.keys()) watchedFiles.set(file, fileRevision(file))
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
            const fresh = reset || needsFreshWorld(state, reloaded, resolvedEntry, targetDir)
            const nextReport = new SimulationReport()
            nextReport.setBot(nextMode, reloaded.options)
            let nextBot: SimulateBotAdapter
            try {
                nextBot = await bootSessionBot(nextMode, reloaded.options, parsed.debug, {
                    loadedModule: reloaded.module,
                    report: nextReport,
                    entryPath: resolvedEntry,
                    targetDir,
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
            state.priorRequests = fresh ? [] : recentRequests(state)
            state.replyChannels = []
            state.bot = nextBot
            state.report = nextReport
            state.loadedModule = reloaded.module
            state.botOptions = reloaded.options
            state.botExportKind = reloaded.exportKind
            state.mode = nextMode
            state.historySecrets = fresh ? nextSecrets : [...new Set([...state.historySecrets, ...nextSecrets])]
            if (fresh) {
                state.stepSeq = state.faultSeq = state.turnSeq = 0
                state.channelId = undefined
                state.references = replayReferences(nextBot.requests())
                if (!Object.hasOwn(nextBot.world.personas, state.persona)) state.persona = parsed.persona
                state.replyRefs.clear()
                state.steps.length = 0
                state.failureCodes.length = 0
                state.failureStatuses.length = 0
                state.timeline.length = 0
                state.emittedDispatches.length = 0
                state.profilerTurns.length = 0
                state.routeTotals.clear()
                state.totalProfiledRequests = 0
                state.totalProfilerWarnings = 0
            }
            showSeededMessages(state)
            state.seenFailures = 0
            state.reloadCount += 1
            state.lastReloadAt = new Date().toISOString()
            state.lastReloadError = null
            if (!reset)
                pushBounded(
                    state.timeline,
                    {
                        id: `reload-${state.reloadCount}`,
                        kind: "system",
                        author: "system",
                        persona: null,
                        channelId: null,
                        content: `Reloaded ${basename(resolvedEntry)} (#${state.reloadCount}, ${fresh ? "fresh world" : "world preserved"})`,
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
    }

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
        try {
            const outcome = await serialize(async () => {
                const persona = parsedBody.persona ?? state.persona
                const { world } = state.bot
                if (typeof persona !== "string" || !Object.hasOwn(world.personas, persona))
                    return { error: "Unknown persona" }
                const beforeReqs = state.bot.requests().length
                const channels = simulationChannels(world, persona)
                const channelId = parsedBody.channelId ?? selectedChannel(world, persona, state.channelId, channels)
                if (
                    typeof channelId !== "string" ||
                    !channels.some((channel) => channel.id === channelId) ||
                    !actorPermissions(state.bot, persona, channelId).canSend
                ) {
                    return { error: "This persona cannot post in the selected channel" }
                }
                const channelRef = recordedChannelRef(state.references, channelId)
                const secrets = configuredSecrets(state.botOptions)
                const maskedContent = maskText(content, secrets)
                const timestamp = new Date().toISOString()
                const replies = await state.bot.say(content, persona, channelId, (message) => {
                    pushBounded(
                        state.timeline,
                        {
                            id: message.id,
                            kind: "user",
                            author: maskText(`@${message.author.username} (${persona})`, secrets),
                            persona,
                            channelId,
                            content: maskedContent,
                            timestamp,
                            turnRestCount: null,
                            turnWarnings: [],
                        },
                        maxTimelineEntries,
                    )
                })
                const stepVar = `step${++state.stepSeq}`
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
                        ...(channelId === world.personas[persona]!.channelId ? {} : { channelId }),
                        ...(channelRef === undefined ? {} : { channelRef }),
                        content: maskedContent,
                        ...recordDevDelivery(state, stepVar, replies, profile),
                    },
                    maxRecordedSteps,
                )
                syncFailureCodes(state)
                return { ok: true as const, state: publishSnapshot(), profile, replyCount: replies.length }
            })
            if ("error" in outcome)
                return sendErrorJson(response, 400, outcome.error, configuredSecrets(state.botOptions))
            sendJson(response, 200, JSON.stringify(outcome))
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
        try {
            const outcome = await serialize(async () => {
                const persona = parsedBody.persona ?? state.persona
                const { world } = state.bot
                if (typeof persona !== "string" || !Object.hasOwn(world.personas, persona))
                    return { error: "Unknown persona" }
                const channelId = world.messages.get(messageId)?.channel_id
                if (channelId) {
                    if (!simulationCanView(world, persona, channelId))
                        return { error: "The target message is unavailable to this persona" }
                    const access = actorPermissions(state.bot, persona, channelId)
                    if (action === "add" ? !access.canAddReaction : !access.canRemoveReaction)
                        return { error: "This persona cannot change the reaction" }
                }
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
                return { ok: true as const, state: publishSnapshot(), profile }
            })
            if ("error" in outcome)
                return sendErrorJson(response, 400, outcome.error, configuredSecrets(state.botOptions))
            sendJson(response, 200, JSON.stringify(outcome))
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
            const snapshot = await serialize(async () => {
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
                    return publishSnapshot()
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
                                timestamp: new Date().toISOString(),
                                turnRestCount: null,
                                turnWarnings: [],
                            },
                            maxTimelineEntries,
                        )
                    }
                    syncFailureCodes(state)
                    return publishSnapshot()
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
                return publishSnapshot()
            })
            sendJson(response, 200, JSON.stringify({ ok: true, state: snapshot }))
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
                return { ok: true as const, state: publishSnapshot(), advancedMs: ms, profile }
            })
            sendJson(response, 200, JSON.stringify(outcome))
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
        try {
            const outcome = await serialize(async () => {
                const { world } = state.bot
                const dispatchPayload =
                    parsedBody.payload ??
                    (dispatchType === "GUILD_MEMBER_ADD"
                        ? world.fixtures.member({ guild_id: world.guild.id, user: world.personas.member.user })
                        : {})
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
                return { ok: true as const, state: publishSnapshot(), profile }
            })
            sendJson(response, 200, JSON.stringify(outcome))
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
                failureStatuses: state.failureStatuses,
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

        if (url.pathname === "/api/persona" || url.pathname === "/api/channel") {
            await serialize(async () => {
                const { world } = state.bot
                if (url.pathname === "/api/persona") {
                    const persona = parsedBody.persona
                    if (typeof persona !== "string" || !Object.hasOwn(world.personas, persona)) {
                        return sendErrorJson(response, 400, "Unknown persona", secrets)
                    }
                    state.persona = persona
                    state.channelId = selectedChannel(world, persona, state.channelId) ?? undefined
                } else {
                    const channelId = parsedBody.channelId
                    if (
                        typeof channelId !== "string" ||
                        !simulationChannels(world, state.persona).some((item) => item.id === channelId)
                    ) {
                        return sendErrorJson(response, 400, "Channel unavailable to this persona", secrets)
                    }
                    state.channelId = channelId
                }
                state.replyChannels = []
                sendJson(response, 200, JSON.stringify({ ok: true, state: publishSnapshot() }))
            })
            return
        }
        if (url.pathname === "/api/say") return handlePostSay(parsedBody, response)
        if (url.pathname === "/api/react") return handlePostReact(parsedBody, response)
        if (url.pathname === "/api/fault") return handlePostFault(parsedBody, response)
        if (url.pathname === "/api/clock") return handlePostClock(parsedBody, response)
        if (url.pathname === "/api/emit") return handlePostEmit(parsedBody, response)
        if (url.pathname === "/api/reload" || url.pathname === "/api/reset") {
            const result = await performReload(url.pathname === "/api/reset" || parsedBody.fresh === true)
            sendJson(
                response,
                result.ok ? 200 : shutdownController.signal.aborted ? 503 : 500,
                JSON.stringify({ ...result, state: buildSnapshot(resolvedEntry, state) }),
            )
            return
        }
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
    function watchDirectory(dir: string): void {
        if (watchers.has(dir)) return
        const watcher = createDirectoryWatcher(dir, (filename) => {
            const file = resolve(dir, filename)
            if (!watching || !watchedFiles.has(file)) return
            const revision = fileRevision(file)
            if (revision !== undefined && watchedFiles.get(file) === revision) return
            if (debounceTimer !== undefined) clearTimeout(debounceTimer)
            debounceTimer = setTimeout(() => {
                debounceTimer = undefined
                if (watching) void performReload()
            }, watchDebounceMs)
        })
        if (!watcher) return
        watchers.set(dir, watcher)
        watcher.on("error", () => {
            watcher.close()
            watchers.delete(dir)
        })
    }
    watching = true
    for (const file of watchedFiles.keys()) watchDirectory(dirname(file))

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
            const slowStopNotice = setTimeout(() => {
                output.write("Waiting for the bot's running work to finish. Press Ctrl+C again to stop now\n")
            }, slowStopNoticeMs)
            if (debounceTimer !== undefined) {
                clearTimeout(debounceTimer)
                debounceTimer = undefined
            }
            clearInterval(keepaliveTimer)
            watching = false
            for (const watcher of watchers.values()) watcher.close()
            for (const client of sseClients) client.end()
            sseClients.clear()
            await new Promise<void>((resolveClose) => {
                server.close(() => resolveClose())
                server.closeAllConnections?.()
            })
            const drainQueue = async () => {
                let pendingQueue: Promise<unknown>
                do {
                    pendingQueue = operationQueue
                    await pendingQueue
                } while (operationQueue !== pendingQueue)
            }
            // A stuck handler never leaves the queue, so the bot stops underneath it once the wait is over
            await settlesWithin(drainQueue(), stopGraceMs)
            if (state.activeFault !== undefined) {
                state.activeFault.route.remove()
                state.activeFault = undefined
            }
            // Teardown errors do not override clean dev server shutdown
            await settlesWithin(state.bot.shutdown(), stopGraceMs)
            clearTimeout(slowStopNotice)
            resolveDone()
        })()
        return closedPromise
    }

    const stop = () => {
        void close()
    }
    const removeSignalHandlers = onStopSignals(["SIGINT", "SIGTERM"], {
        stop,
        force: (signal) => {
            removeSignalHandlers()
            endWithSignal(signal)
        },
    })
    if (environment.signal !== undefined) {
        if (environment.signal.aborted) void close()
        else environment.signal.addEventListener("abort", stop, { once: true })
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
        removeSignalHandlers()
        environment.signal?.removeEventListener("abort", stop)
        await close()
    }
}
