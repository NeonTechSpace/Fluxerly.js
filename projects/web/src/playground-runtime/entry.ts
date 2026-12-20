// Isolated iframe runtime for the Fluxerly.js browser SDK sandbox.
// Runs the real @neontechspace/fluxerly SDK and createTestBot in memory with zero network access
import "./shims/install-globals"
import { processStartMs, sdkMeta, setProcessOutputListener } from "./shims/install-globals"
import { createNodeTestRunner, nodeAssertStrictModule } from "./shims/node-test-assert"
import * as nodeTimersPromises from "./shims/node-timers-promises"
import { inspect } from "./shims/node-util"
import * as fluxerly from "../../../sdk/dist/index.js"
import * as fluxerlyTesting from "../../../sdk/dist/testing.js"
import * as fluxerlyEffect from "../../../sdk/dist/effect.js"
import * as fluxerlyEffectTesting from "../../../sdk/dist/effect-testing.js"
import { decodeMessage } from "../../../sdk/dist/internal/message.js"
import { isTestWorld, testWorldOptionKeys } from "../../../sdk/dist/internal/testing/world.js"
import { createSimulatedEffectClock } from "../../../sdk/src/internal/simulation-clock.ts"
import {
    personaKeys,
    playgroundWorld,
    requireChannel,
    resolvePersona,
    resolvePlaygroundSetup,
    snapshotWorld,
} from "./world"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Console from "effect/Console"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as DateTime from "effect/DateTime"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Ref from "effect/Ref"
import * as Schedule from "effect/Schedule"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { transform } from "sucrase"
import type {
    ParentToSandboxMessage,
    SandboxBotReply,
    SandboxConsoleEntry,
    SandboxEmbed,
    SandboxErrorPayload,
    SandboxFaultKind,
    SandboxGatewayEntry,
    SandboxLogEntry,
    SandboxMessageEdit,
    SandboxMode,
    SandboxPersona,
    SandboxPoll,
    SandboxReaction,
    SandboxRestEntry,
    SandboxTelemetry,
    SandboxToParentMessage,
    SandboxValidationError,
} from "./protocol"

const effectModules: Readonly<Record<string, unknown>> = Object.freeze<Record<string, unknown>>({
    Cause,
    Console,
    Context,
    Data,
    DateTime,
    Duration,
    Effect,
    Exit,
    Fiber,
    Layer,
    Match,
    Option,
    Queue,
    Ref,
    Schedule,
    Scope,
    Stream,
})

const effectModuleAliases: readonly (readonly [string, unknown])[] = Object.entries(effectModules).map(
    ([name, mod]) => [`effect/${name}`, mod] as const,
)

const gatewayOpNames: Readonly<Record<number, string>> = {
    0: "DISPATCH",
    1: "HEARTBEAT",
    2: "IDENTIFY",
    3: "PRESENCE_UPDATE",
    4: "VOICE_STATE_UPDATE",
    6: "RESUME",
    7: "RECONNECT",
    8: "REQUEST_GUILD_MEMBERS",
    9: "INVALID_SESSION",
    10: "HELLO",
    11: "HEARTBEAT_ACK",
    12: "GATEWAY_ERROR",
    14: "LAZY_REQUEST",
    28: "FORUM_UNREADS",
}

const maxConsoleEntriesPerRun = 100
const maxConsoleLineChars = 2_000
const maxPrettyJsonChars = 16_384

type DefaultTestBot = fluxerlyTesting.TestBot
type DefaultTestClient = fluxerlyTesting.TestClient
type ArmedFaultKind = Exclude<SandboxFaultKind, "disconnect">

interface SandboxTestRest {
    respond(
        matcher: fluxerlyTesting.TestRequestMatcher,
        response: fluxerlyTesting.TestResponse | fluxerlyTesting.TestResponder,
    ): { remove(): void }
    respondOnce(
        matcher: fluxerlyTesting.TestRequestMatcher,
        response: fluxerlyTesting.TestResponse | fluxerlyTesting.TestResponder,
    ): { remove(): void }
}

interface RequestMeta {
    readonly status?: number
    readonly faultInjected: boolean
    readonly handled?: boolean
    readonly responseBody?: string
    readonly sentMessage?: fluxerlyTesting.WireMessage
    readonly editedMessage?: fluxerlyTesting.WireMessage
    readonly deletedId?: string
    readonly minLogIndex?: number
    readonly completedSeq?: number
}

interface SandboxBotState {
    readonly rest: SandboxTestRest
    readonly world: fluxerlyTesting.TestWorld
    readonly requestMeta: WeakMap<object, RequestMeta>
    readonly trackedReactionMessageIds: Set<string>
    readonly polls: Map<string, NonNullable<fluxerlyTesting.WireMessage["poll"]>>
    readonly worldInstalledByHarness: boolean
    completedSeq: number
}

interface BotTurnDelta {
    readonly inputId?: string
    readonly replies: readonly SandboxBotReply[]
    readonly edits: readonly SandboxMessageEdit[]
    readonly deletedIds: readonly string[]
    readonly reactions: Readonly<Record<string, readonly SandboxReaction[]>>
}

type Interaction = Extract<ParentToSandboxMessage, { type: "react" | "vote" }>

type BotAction = Extract<ParentToSandboxMessage, { type: "say" | "emit" | "clock" }>
type BootSetup = Awaited<ReturnType<typeof resolvePlaygroundSetup>>

interface ActiveBotHandle {
    readonly kind: "default" | "effect"
    readonly botName: string
    readonly canSay: boolean
    readonly rest: SandboxTestRest
    readonly state: SandboxBotState
    totalSendCount(): number
    handlerFailures(): number
    perform(action: BotAction): Promise<BotTurnDelta>
    interact(request: Interaction): Promise<BotTurnDelta>
    disconnect(): Promise<void>
    telemetry(): SandboxTelemetry
    dispose(): Promise<void>
}

let activeHandle: ActiveBotHandle | undefined
let activeFault: { readonly fault: ArmedFaultKind; readonly route: { remove(): void } } | undefined
let latestRunId = 0

function currentArmedFault(): SandboxFaultKind | null {
    return activeFault?.fault ?? null
}
let runConsoleCount = 0
let consoleSeq = 1
let rejectedSendIndexes = new Set<number>()

const isWorkerScope = typeof (globalThis as { importScripts?: unknown }).importScripts === "function"

function post(message: SandboxToParentMessage): void {
    if (isWorkerScope) {
        ;(globalThis as unknown as { postMessage(payload: SandboxToParentMessage): void }).postMessage(message)
        return
    }
    globalThis.parent?.postMessage(message, "*")
}

function emitConsole(level: SandboxConsoleEntry["level"], parts: readonly unknown[], expectedRunId?: number): void {
    if (expectedRunId !== undefined && expectedRunId !== latestRunId) return
    const runId = expectedRunId ?? latestRunId
    runConsoleCount += 1
    if (runConsoleCount > maxConsoleEntriesPerRun + 1) return
    const now = Date.now()
    if (runConsoleCount === maxConsoleEntriesPerRun + 1) {
        post({
            type: "console",
            runId,
            entry: {
                id: consoleSeq++,
                level: "warn",
                text: `Console output truncated after ${maxConsoleEntriesPerRun} lines`,
                at: now,
            },
        })
        return
    }
    const rawText = parts
        .map((part) => {
            if (typeof part === "string") return part
            if (part instanceof Error) return fluxerly.describeError(part)
            return inspect(part, { depth: 4 })
        })
        .join(" ")
    const text = rawText.length > maxConsoleLineChars ? `${rawText.slice(0, maxConsoleLineChars - 3)}...` : rawText
    post({
        type: "console",
        runId,
        entry: {
            id: consoleSeq++,
            level,
            text,
            at: now,
        },
    })
}

setProcessOutputListener((stream, chunk) => {
    const trimmed = chunk.trimEnd()
    if (!trimmed) return
    emitConsole(stream === "stderr" ? "error" : "log", [trimmed])
})

function emptyTelemetry(): SandboxTelemetry {
    return {
        logs: [],
        requests: [],
        gateway: [],
        counters: {
            rateLimitWaits: 0,
            resumes: 0,
        },
    }
}

const jsonPreviewCache = new WeakMap<object, string>()
const jsonPrettyCache = new WeakMap<object, string | undefined>()
const serializedLogCache = new WeakMap<object, SandboxLogEntry>()
const serializedGatewayCache = new WeakMap<object, { readonly summary: string; readonly payload?: string }>()
let lastCompiledSource: string | undefined
let lastCompiledCode: string | undefined

function safeJsonPreview(value: unknown): string | undefined {
    if (value === undefined) return undefined
    if (typeof value === "object" && value !== null) {
        const cached = jsonPreviewCache.get(value)
        if (cached !== undefined) return cached
    }
    let result: string
    try {
        const text = JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item))
        result = text.length > 260 ? `${text.slice(0, 257)}...` : text
    } catch {
        result = inspect(value, { depth: 2 })
    }
    if (typeof value === "object" && value !== null) jsonPreviewCache.set(value, result)
    return result
}

function safeJsonPretty(value: unknown): string | undefined {
    if (value === undefined) return undefined
    if (typeof value === "object" && value !== null && jsonPrettyCache.has(value)) {
        return jsonPrettyCache.get(value)
    }
    let result: string | undefined
    try {
        const text = JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item), 2)
        result =
            text === undefined
                ? undefined
                : text.length > maxPrettyJsonChars
                  ? `${text.slice(0, maxPrettyJsonChars - 16)}\n... (truncated)`
                  : text
    } catch {
        const raw = inspect(value, { depth: 4 })
        result = raw.length > maxPrettyJsonChars ? `${raw.slice(0, maxPrettyJsonChars - 16)}\n... (truncated)` : raw
    }
    if (typeof value === "object" && value !== null) jsonPrettyCache.set(value, result)
    return result
}

function normalizeMessageText(text: string): string {
    return text.replaceAll("\f", "").replaceAll("\u202e", "").trim()
}

function serializeEmbed(raw: unknown): SandboxEmbed | undefined {
    if (typeof raw !== "object" || raw === null) return undefined
    const item = raw as Record<string, unknown>
    const author =
        typeof item.author === "object" && item.author !== null ? (item.author as Record<string, unknown>) : undefined
    const footer =
        typeof item.footer === "object" && item.footer !== null ? (item.footer as Record<string, unknown>) : undefined
    const fields = Array.isArray(item.fields)
        ? item.fields
              .filter((field): field is Record<string, unknown> => typeof field === "object" && field !== null)
              .map((field) => ({
                  name: typeof field.name === "string" ? field.name : "",
                  value: typeof field.value === "string" ? field.value : "",
                  inline: field.inline === true,
              }))
        : []
    return {
        ...(typeof item.title === "string" ? { title: item.title } : {}),
        ...(typeof item.url === "string" ? { url: item.url } : {}),
        ...(typeof item.description === "string" ? { description: item.description } : {}),
        ...(typeof item.color === "number" ? { color: item.color } : {}),
        ...(typeof author?.name === "string" ? { authorName: author.name } : {}),
        ...(typeof footer?.text === "string" ? { footerText: footer.text } : {}),
        ...(typeof item.timestamp === "string" ? { timestamp: item.timestamp } : {}),
        fields,
    }
}

function snapshotMessageReactions(state: SandboxBotState, messageId: string): readonly SandboxReaction[] {
    const entries = state.world.reactions(messageId)
    if (entries.length === 0) return []
    const channelId = state.world.messages.get(messageId)?.channel_id
    const dm = channelId !== undefined && state.world.dmChannels.has(channelId)
    const list: SandboxReaction[] = []
    for (const entry of entries) {
        if (entry.count <= 0) continue
        const userSet = new Set(entry.userIds)
        const actors = personaKeys.filter((persona) => {
            const actor = state.world.personas[persona]
            return actor && dm === (persona === "dm") && userSet.has(actor.user.id)
        })
        const byUser = entry.userIds.some((id) => id !== state.world.botUser.id)
        list.push({
            emoji: entry.emoji,
            count: entry.count,
            byBot: entry.byBot,
            byUser,
            actors,
        })
    }
    return list
}

function snapshotAllReactions(state: SandboxBotState): Readonly<Record<string, readonly SandboxReaction[]>> {
    const out: Record<string, readonly SandboxReaction[]> = {}
    for (const messageId of state.trackedReactionMessageIds) {
        out[messageId] = snapshotMessageReactions(state, messageId)
    }
    return out
}

function messagePoll(state: SandboxBotState, id: string): SandboxPoll | undefined {
    const message = state.world.messages.get(id)
    if (!message?.poll) return undefined
    state.polls.set(id, message.poll)
    const dm = state.world.dmChannels.has(message.channel_id)
    const votes: SandboxPoll["votes"] = {}
    for (const persona of personaKeys) {
        if (!state.world.personas[persona] || dm !== (persona === "dm")) continue
        const ids = state.world.pollVotes?.(id, persona)
        if (ids?.length) votes[persona] = ids
    }
    return { ...message.poll, dm, votes }
}

function serializeReply(
    message: unknown,
    fallbackAuthor: string,
    state?: SandboxBotState,
    requestId?: number,
): SandboxBotReply {
    const raw = (typeof message === "object" && message !== null ? message : {}) as Record<string, unknown>
    const author =
        typeof raw.author === "object" && raw.author !== null ? (raw.author as Record<string, unknown>) : undefined
    const embeds = Array.isArray(raw.embeds)
        ? raw.embeds.map(serializeEmbed).filter((embed): embed is SandboxEmbed => embed !== undefined)
        : []
    const id = typeof raw.id === "string" ? raw.id : String(Math.random())
    const channelId = typeof raw.channel_id === "string" ? raw.channel_id : undefined
    const reactions = state ? snapshotMessageReactions(state, id) : []
    const poll = state && messagePoll(state, id)
    return {
        id,
        ...(channelId ? { channelId } : {}),
        ...(requestId !== undefined ? { requestId } : {}),
        author: typeof author?.username === "string" ? author.username : fallbackAuthor,
        content: typeof raw.content === "string" ? raw.content : "",
        embeds,
        ...(poll ? { poll } : {}),
        ...(reactions.length > 0 ? { reactions } : {}),
    }
}

function seededReplies(handle: ActiveBotHandle): readonly SandboxBotReply[] {
    const { state, botName } = handle
    const seeded = Array.from(state.world.messages.values()).slice(-80)
    return seeded.map((message) => {
        if (state.world.reactions(message.id).length) state.trackedReactionMessageIds.add(message.id)
        return serializeReply(message, botName, state)
    })
}

function serializeValidationErrors(raw: unknown): readonly SandboxValidationError[] | undefined {
    if (!Array.isArray(raw) || raw.length === 0) return undefined
    const items: SandboxValidationError[] = []
    for (const item of raw.slice(0, 32)) {
        if (typeof item !== "object" || item === null) continue
        const entry = item as Record<string, unknown>
        if (typeof entry.explanation !== "string") continue
        items.push({
            ...(typeof entry.path === "string" && entry.path.length > 0 ? { path: entry.path } : {}),
            ...(typeof entry.providerCode === "string" && entry.providerCode.length > 0
                ? { providerCode: entry.providerCode }
                : {}),
            explanation: entry.explanation,
        })
    }
    return items.length > 0 ? items : undefined
}

function routeMatchesPath(template: string, path: string): boolean {
    const cleanTemplate = template.split("?")[0] ?? template
    const cleanPath = path.split("?")[0] ?? path
    const expected = cleanTemplate.split("/")
    const actual = cleanPath.split("/")
    if (expected.length !== actual.length) return false
    return expected.every((segment, idx) => {
        if (segment === actual[idx]) return true
        return segment.startsWith(":") || (segment.startsWith("{") && segment.endsWith("}"))
    })
}

function isMessageSendPath(method: string, path: string): boolean {
    return method === "POST" && /^\/channels\/[^/]+\/messages$/.test(path)
}

function isMessageEditPath(method: string, path: string): boolean {
    return method === "PATCH" && /^\/channels\/[^/]+\/messages\/[^/]+$/.test(path)
}

function isMessageDeletePath(method: string, path: string): boolean {
    return method === "DELETE" && /^\/channels\/[^/]+\/messages\/[^/]+$/.test(path)
}

interface MatchedRestLog {
    readonly status?: number
    readonly requestId?: number
}

/** Pair SDK rest.request debug logs with recorded TestRequest entries for accurate status and #requestId */
function matchRestRequestLogs(
    rawLogs: readonly unknown[],
    allRequests: readonly unknown[],
    state?: SandboxBotState,
): WeakMap<object, MatchedRestLog> {
    const restRequestLogs: {
        readonly logIndex: number
        readonly method?: string
        readonly route?: string
        readonly status?: number
        readonly requestId?: number
        used: boolean
    }[] = []
    for (let logIndex = 0; logIndex < rawLogs.length; logIndex++) {
        const entry = rawLogs[logIndex] as Record<string, unknown>
        if (entry.code !== "rest.request") continue
        const fields =
            typeof entry.fields === "object" && entry.fields !== null
                ? (entry.fields as Record<string, unknown>)
                : undefined
        restRequestLogs.push({
            logIndex,
            ...(typeof fields?.method === "string" ? { method: fields.method.toUpperCase() } : {}),
            ...(typeof entry.route === "string" ? { route: entry.route } : {}),
            ...(typeof entry.status === "number" ? { status: entry.status } : {}),
            ...(typeof entry.requestId === "number" ? { requestId: entry.requestId } : {}),
            used: false,
        })
    }

    let firstUnused = 0
    const matchRestLog = (method: string, path: string, minLogIndex: number, expectedStatus?: number) => {
        const take = (
            predicate: (candidate: (typeof restRequestLogs)[number]) => boolean,
        ): (typeof restRequestLogs)[number] | undefined => {
            while (restRequestLogs[firstUnused]?.used) firstUnused++
            for (let index = firstUnused; index < restRequestLogs.length; index++) {
                const candidate = restRequestLogs[index]!
                if (candidate.used) continue
                if (candidate.logIndex < minLogIndex) continue
                if (!predicate(candidate)) continue
                candidate.used = true
                return candidate
            }
            return undefined
        }
        const methodMatches = (candidate: (typeof restRequestLogs)[number]) =>
            !candidate.method || candidate.method === method
        const routeMatches = (candidate: (typeof restRequestLogs)[number]) =>
            !candidate.route || routeMatchesPath(candidate.route, path)
        if (expectedStatus !== undefined) {
            const exactWithStatus = take(
                (candidate) =>
                    methodMatches(candidate) && routeMatches(candidate) && candidate.status === expectedStatus,
            )
            if (exactWithStatus) return exactWithStatus
        }
        const exact = take((candidate) => methodMatches(candidate) && routeMatches(candidate))
        if (exact) return exact
        if (expectedStatus !== undefined) {
            const methodWithStatus = take(
                (candidate) => methodMatches(candidate) && candidate.status === expectedStatus,
            )
            if (methodWithStatus) return methodWithStatus
        }
        return take((candidate) => methodMatches(candidate))
    }

    const constrained: { readonly req: Record<string, unknown>; readonly meta: RequestMeta }[] = []
    const unconstrained: Record<string, unknown>[] = []
    for (const item of allRequests) {
        if (typeof item !== "object" || item === null) continue
        const req = item as Record<string, unknown>
        const meta = state?.requestMeta.get(req)
        if (meta?.minLogIndex !== undefined) {
            constrained.push({ req, meta })
        } else {
            unconstrained.push(req)
        }
    }
    constrained.sort(
        (a, b) =>
            (a.meta.minLogIndex ?? 0) - (b.meta.minLogIndex ?? 0) ||
            (a.meta.completedSeq ?? 0) - (b.meta.completedSeq ?? 0),
    )

    const matches = new WeakMap<object, MatchedRestLog>()
    for (const { req, meta } of constrained) {
        const method = typeof req.method === "string" ? req.method : "GET"
        const path = typeof req.path === "string" ? req.path : "/"
        const matched = matchRestLog(method, path, meta.minLogIndex ?? 0, meta.status)
        if (matched) matches.set(req, matched)
    }
    for (const req of unconstrained) {
        const method = typeof req.method === "string" ? req.method : "GET"
        const path = typeof req.path === "string" ? req.path : "/"
        const meta = state?.requestMeta.get(req)
        const matched = matchRestLog(method, path, 0, meta?.status)
        if (matched) matches.set(req, matched)
    }
    return matches
}

function collectTelemetry(
    source: {
        logs(): readonly unknown[]
        requests(): readonly unknown[]
        commands(): readonly unknown[]
        counters(): Record<string, unknown>
    },
    state?: SandboxBotState,
): SandboxTelemetry {
    const rawLogs = source.logs()
    const logs: SandboxLogEntry[] = rawLogs.slice(-80).map((item) => {
        if (typeof item === "object" && item !== null) {
            const cached = serializedLogCache.get(item)
            if (cached) return cached
        }
        const entry = item as Record<string, unknown>
        const error =
            typeof entry.error === "object" && entry.error !== null
                ? (entry.error as Record<string, unknown>)
                : undefined
        const parsedTime =
            typeof entry.time === "number"
                ? entry.time
                : typeof entry.time === "string"
                  ? Date.parse(entry.time)
                  : Number.NaN
        const validationErrors = serializeValidationErrors(error?.validationErrors)
        const serialized: SandboxLogEntry = {
            time: Number.isFinite(parsedTime) ? parsedTime : Date.now(),
            level: typeof entry.level === "string" ? entry.level : "info",
            category: typeof entry.category === "string" ? entry.category : "sdk",
            code: typeof entry.code === "string" ? entry.code : "",
            message: typeof entry.message === "string" ? entry.message : "",
            ...(typeof entry.hint === "string" && entry.hint.length > 0 ? { hint: entry.hint } : {}),
            ...(typeof entry.requestId === "number" ? { requestId: entry.requestId } : {}),
            ...(typeof entry.status === "number" ? { status: entry.status } : {}),
            ...(typeof entry.delayMs === "number" ? { delayMs: entry.delayMs } : {}),
            ...(typeof error?.name === "string" ? { errorName: error.name } : {}),
            ...(typeof error?.code === "string" ? { errorCode: error.code } : {}),
            ...(typeof error?.message === "string" ? { errorMessage: error.message } : {}),
            ...(typeof error?.hint === "string" ? { errorHint: error.hint } : {}),
            ...(typeof error?.retryable === "boolean" ? { errorRetryable: error.retryable } : {}),
            ...(typeof error?.retryAfterMs === "number" ? { errorRetryAfterMs: error.retryAfterMs } : {}),
            ...(validationErrors ? { errorValidationErrors: validationErrors } : {}),
        }
        if (typeof item === "object" && item !== null) serializedLogCache.set(item, serialized)
        return serialized
    })

    const allRequests = source.requests()
    const logMatches = matchRestRequestLogs(rawLogs, allRequests, state)
    const start = Math.max(0, allRequests.length - 80)
    const requests: SandboxRestEntry[] = allRequests.slice(start).map((item, idx) => {
        const req = item as Record<string, unknown>
        const method = typeof req.method === "string" ? req.method : "GET"
        const path = typeof req.path === "string" ? req.path : "/"
        const matched = req.matched === true
        const meta = state?.requestMeta.get(req)
        const logMatch = logMatches.get(req)
        const autoMessage = !matched && (isMessageSendPath(method, path) || isMessageEditPath(method, path))
        const status =
            typeof req.responseStatus === "number"
                ? req.responseStatus
                : (meta?.status ?? logMatch?.status ?? (autoMessage ? 200 : !matched ? 404 : undefined))
        const responseBody =
            meta?.responseBody ??
            (!matched && !autoMessage
                ? safeJsonPretty({ code: "NOT_FOUND", message: `No test response matches ${method} ${path}` })
                : undefined)
        const body = safeJsonPretty(req.body)
        return {
            index: start + idx + 1,
            method,
            path,
            matched,
            faultInjected: meta?.faultInjected === true,
            ...(status !== undefined ? { status } : {}),
            ...(logMatch?.requestId !== undefined ? { requestId: logMatch.requestId } : {}),
            bodyPreview: safeJsonPreview(req.body),
            ...(body !== undefined ? { body } : {}),
            ...(responseBody !== undefined ? { responseBody } : {}),
        }
    })

    const gateway: SandboxGatewayEntry[] = source
        .commands()
        .slice(-60)
        .map((item, index) => {
            const cmd = item as Record<string, unknown>
            const op = typeof cmd.op === "number" ? cmd.op : -1
            let cached = typeof item === "object" && item !== null ? serializedGatewayCache.get(item) : undefined
            if (!cached) {
                const payload = safeJsonPretty(cmd.d)
                cached = {
                    summary: safeJsonPreview(cmd.d) ?? "null",
                    ...(payload !== undefined ? { payload } : {}),
                }
                if (typeof item === "object" && item !== null) serializedGatewayCache.set(item, cached)
            }
            return {
                index: index + 1,
                op,
                opName: gatewayOpNames[op] ?? `OP_${op}`,
                shardId: typeof cmd.shardId === "number" ? cmd.shardId : null,
                summary: cached.summary,
                ...(cached.payload !== undefined ? { payload: cached.payload } : {}),
            }
        })

    const rawCounters = source.counters()
    const num = (key: string) => (typeof rawCounters[key] === "number" ? (rawCounters[key] as number) : 0)
    return {
        logs,
        requests,
        gateway,
        counters: {
            rateLimitWaits: num("rateLimitWaits"),
            resumes: num("resumes"),
        },
    }
}

function serializeError(error: unknown): SandboxErrorPayload {
    if (error instanceof Error) {
        const loc = (error as { loc?: { line?: number; column?: number } }).loc
        return {
            name: error.name || "Error",
            message: error instanceof fluxerly.FluxerlyError ? fluxerly.describeError(error) : error.message,
            ...(typeof loc?.line === "number" ? { line: loc.line } : {}),
            ...(typeof loc?.column === "number" ? { column: loc.column } : {}),
        }
    }
    return { name: "Error", message: String(error) }
}

async function disposeActive(): Promise<void> {
    activeFault?.route.remove()
    activeFault = undefined
    const current = activeHandle
    activeHandle = undefined
    if (!current) return
    try {
        await current.dispose()
    } catch {
        // Ignore shutdown errors from previous sandbox runs
    }
}

async function waitForGatewayRecovery(
    getState: () => string,
    getCounters: () => { readonly resumes: number; readonly reconnects: number },
    beforeResumes: number,
    beforeReconnects: number,
): Promise<void> {
    const deadline = performance.now() + 4_000
    while (performance.now() < deadline) {
        const current = getCounters()
        if ((current.resumes > beforeResumes || current.reconnects > beforeReconnects) && getState() === "Connected") {
            return
        }
        await new Promise((resolve) => globalThis.setTimeout(resolve, 40))
    }
    throw new Error("The gateway did not reconnect within four seconds")
}

async function waitForBotSettle(
    runIdle: () => Promise<void>,
    snapshotActivity: () => {
        readonly key: string
        readonly waitingOnCollector: boolean
    },
): Promise<void> {
    let settled = false
    let pollTimer: ReturnType<typeof setTimeout> | undefined
    const stopPoll = () => {
        if (pollTimer !== undefined) {
            globalThis.clearTimeout(pollTimer)
            pollTimer = undefined
        }
    }

    const idlePromise = runIdle().then(
        () => {
            settled = true
            stopPoll()
        },
        (error: unknown) => {
            settled = true
            stopPoll()
            throw error
        },
    )

    const collectorQuietPromise = new Promise<void>((resolve) => {
        let lastKey = ""
        let quietTicks = 0
        const tick = () => {
            if (settled) return
            const snap = snapshotActivity()
            if (snap.waitingOnCollector) {
                if (snap.key === lastKey) {
                    quietTicks += 1
                    if (quietTicks >= 3) {
                        settled = true
                        stopPoll()
                        resolve()
                        return
                    }
                } else {
                    lastKey = snap.key
                    quietTicks = 1
                }
            } else {
                lastKey = snap.key
                quietTicks = 0
            }
            pollTimer = globalThis.setTimeout(tick, snap.waitingOnCollector ? 8 : 20)
        }
        pollTimer = globalThis.setTimeout(tick, 16)
    })

    // Prevent unhandled rejections if the collector pause resolves before a later teardown aborts idle
    void idlePromise.catch(() => {})
    await Promise.race([idlePromise, collectorQuietPromise])
}

const nullBodyStatuses = new Set([204, 205, 304])

function isValidTestResponseDescription(
    value: unknown,
): value is { readonly status?: number; readonly headers?: Record<string, string>; readonly body?: unknown } {
    if (typeof value !== "object" || value === null) return false
    const desc = value as { readonly status?: unknown; readonly headers?: unknown; readonly body?: unknown }
    if (
        desc.status !== undefined &&
        (typeof desc.status !== "number" ||
            !Number.isSafeInteger(desc.status) ||
            desc.status < 200 ||
            desc.status > 599)
    ) {
        return false
    }
    if (desc.status !== undefined && nullBodyStatuses.has(desc.status) && desc.body !== undefined) {
        return false
    }
    if (
        desc.headers !== undefined &&
        (typeof desc.headers !== "object" ||
            desc.headers === null ||
            Array.isArray(desc.headers) ||
            Object.values(desc.headers).some((entry) => typeof entry !== "string"))
    ) {
        return false
    }
    return true
}

function trackResponseBody(
    response: Response,
    headersLogIndex: number,
    onBodyDone: (overrideMinLogIndex?: number) => void,
): Response {
    const originalBody = response.body
    if (!originalBody || typeof ReadableStream !== "function") {
        onBodyDone(headersLogIndex)
        return response
    }
    let done = false
    let pulled = false
    let cancelling = false
    const finish = (overrideMinLogIndex?: number) => {
        if (done) return
        done = true
        onBodyDone(overrideMinLogIndex)
    }
    const reader = originalBody.getReader()
    const trackedBody = new ReadableStream<Uint8Array>(
        {
            async pull(controller) {
                pulled = true
                try {
                    const { done: streamDone, value } = await reader.read()
                    if (cancelling) return
                    if (streamDone) {
                        finish()
                        controller.close()
                        return
                    }
                    if (value !== undefined) controller.enqueue(value)
                } catch (error) {
                    if (cancelling) return
                    finish()
                    controller.error(error)
                }
            },
            async cancel(reason) {
                cancelling = true
                // If no chunk was ever pulled (unread body cancelled by attempt.ts release after rest.request
                // already logged), record completion immediately with headersLogIndex so delayed cleanup cannot
                // reorder it behind later requests. Otherwise wait for delayed stream cancellation to settle
                if (!pulled) {
                    finish(headersLogIndex)
                    return await reader.cancel(reason)
                }
                try {
                    return await reader.cancel(reason)
                } finally {
                    finish()
                }
            },
        },
        { highWaterMark: 0 },
    )
    return new Response(trackedBody, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
    })
}

function cloneStaticResponse(response: Response): Response {
    const cloned = response.clone()
    const originalBody = cloned.body
    if (!originalBody || typeof ReadableStream !== "function") return cloned
    const reader = originalBody.getReader()
    let closed = false
    const body = new ReadableStream<Uint8Array>(
        {
            async pull(controller) {
                try {
                    const { done, value } = await reader.read()
                    if (closed) return
                    if (done) {
                        closed = true
                        controller.close()
                        return
                    }
                    if (value !== undefined) controller.enqueue(value)
                } catch (error) {
                    if (closed) return
                    closed = true
                    controller.error(error)
                }
            },
            cancel(reason) {
                if (closed) return
                closed = true
                // Detach this clone's tee branch without awaiting the registered Response's uncancelled sibling branch
                void reader.cancel(reason).catch(() => {})
            },
        },
        { highWaterMark: 0 },
    )
    return new Response(body, {
        status: cloned.status,
        statusText: cloned.statusText,
        headers: cloned.headers,
    })
}

function wrapSandboxRest<R extends SandboxTestRest>(
    rest: R,
    getLogs: () => readonly unknown[],
    state: SandboxBotState,
): R {
    const register = (
        method: "respond" | "respondOnce",
        matcher: fluxerlyTesting.TestRequestMatcher,
        response: fluxerlyTesting.TestResponse | fluxerlyTesting.TestResponder,
    ) => {
        const apply = (nextResponse: fluxerlyTesting.TestResponse | fluxerlyTesting.TestResponder) =>
            method === "respondOnce" ? rest.respondOnce(matcher, nextResponse) : rest.respond(matcher, nextResponse)
        // Preserve eager SDK validation on invalid static responses (consumed Response or invalid description)
        let responder: fluxerlyTesting.TestResponder
        if (typeof response === "function") {
            responder = response
        } else if (response instanceof Response) {
            if (response.bodyUsed) return apply(response)
            responder = () => cloneStaticResponse(response)
        } else if (isValidTestResponseDescription(response)) {
            responder = () => response
        } else {
            return apply(response)
        }
        return apply((request) => {
            const recordCompletion = (
                result?: unknown,
                overrideMinLogIndex?: number,
                extraMeta?: Pick<RequestMeta, "responseBody" | "sentMessage">,
            ) => {
                const existing = state.requestMeta.get(request)
                let resolvedStatus = existing?.status
                if (resolvedStatus === undefined) {
                    if (result instanceof Response) {
                        resolvedStatus = result.status
                    } else if (typeof result === "object" && result !== null) {
                        const desc = result as { readonly status?: unknown; readonly body?: unknown }
                        if (
                            typeof desc.status === "number" &&
                            Number.isSafeInteger(desc.status) &&
                            desc.status >= 200 &&
                            desc.status <= 599
                        ) {
                            resolvedStatus = desc.status
                        } else if (desc.status === undefined) {
                            resolvedStatus = desc.body === undefined ? 204 : 200
                        }
                    }
                }
                const responseBody = existing?.responseBody ?? extraMeta?.responseBody
                const sentMessage = existing?.sentMessage ?? extraMeta?.sentMessage
                state.requestMeta.set(request, {
                    ...(existing ?? { faultInjected: false }),
                    ...(resolvedStatus !== undefined ? { status: resolvedStatus } : {}),
                    ...(responseBody !== undefined ? { responseBody } : {}),
                    ...(sentMessage !== undefined ? { sentMessage } : {}),
                    minLogIndex: overrideMinLogIndex ?? getLogs().length,
                    completedSeq: ++state.completedSeq,
                })
            }
            const finalize = (resolved: fluxerlyTesting.TestResponse): fluxerlyTesting.TestResponse => {
                const headersLogIndex = getLogs().length
                if (resolved instanceof Response) {
                    if (resolved.bodyUsed) {
                        recordCompletion(resolved)
                        return resolved
                    }
                    return trackResponseBody(resolved, headersLogIndex, (overrideMinLogIndex) =>
                        recordCompletion(resolved, overrideMinLogIndex),
                    )
                }
                if (isValidTestResponseDescription(resolved)) {
                    const status = resolved.status ?? (resolved.body === undefined ? 204 : 200)
                    const bodyText = resolved.body === undefined ? null : JSON.stringify(resolved.body)
                    const responseBody = resolved.body === undefined ? undefined : safeJsonPretty(resolved.body)
                    const sentMessage =
                        !("outcome" in request) &&
                        isMessageSendPath(request.method, request.path) &&
                        status >= 200 &&
                        status < 300 &&
                        decodeMessage(resolved.body)
                            ? (resolved.body as fluxerlyTesting.WireMessage)
                            : undefined
                    const extraMeta = {
                        ...(responseBody !== undefined ? { responseBody } : {}),
                        ...(sentMessage !== undefined ? { sentMessage } : {}),
                    }
                    const headers =
                        resolved.body === undefined
                            ? { ...resolved.headers }
                            : { "content-type": "application/json", ...resolved.headers }
                    const wrapped = new Response(bodyText, { status, headers })
                    return trackResponseBody(wrapped, headersLogIndex, (overrideMinLogIndex) =>
                        recordCompletion(wrapped, overrideMinLogIndex, extraMeta),
                    )
                }
                recordCompletion(resolved)
                return resolved
            }
            try {
                const out = responder(request)
                if (
                    out !== null &&
                    (typeof out === "object" || typeof out === "function") &&
                    "then" in out &&
                    typeof (out as PromiseLike<unknown>).then === "function"
                ) {
                    return (out as Promise<fluxerlyTesting.TestResponse>).then(
                        (resolved) => {
                            try {
                                return finalize(resolved)
                            } catch (error) {
                                recordCompletion()
                                throw error
                            }
                        },
                        (error) => {
                            recordCompletion()
                            throw error
                        },
                    )
                }
                return finalize(out as fluxerlyTesting.TestResponse)
            } catch (error) {
                recordCompletion()
                throw error
            }
        })
    }
    const wrapped: SandboxTestRest = {
        respond: (matcher, response) => register("respond", matcher, response),
        respondOnce: (matcher, response) => register("respondOnce", matcher, response),
    }
    return Object.freeze(wrapped) as R
}

const reactionMutationPathPattern = /^\/channels\/[^/]+\/messages\/([^/]+)\/reactions(?:\/|$)/
const supportedWorldOptionKeys = new Set(testWorldOptionKeys)

function recordWorldHandled(state: SandboxBotState, event: fluxerlyTesting.TestWorldHandledEvent): void {
    const responseBody = event.body === undefined ? undefined : safeJsonPretty(event.body)
    state.requestMeta.set(event.request, {
        status: event.status,
        faultInjected: false,
        handled: true,
        ...(responseBody !== undefined ? { responseBody } : {}),
        ...(event.sentMessage ? { sentMessage: event.sentMessage } : {}),
        ...(event.editedMessage ? { editedMessage: event.editedMessage } : {}),
        ...(event.deletedMessageId ? { deletedId: event.deletedMessageId } : {}),
    })
    if (event.deletedMessageId) {
        state.trackedReactionMessageIds.delete(event.deletedMessageId)
        return
    }
    if (
        event.status >= 200 &&
        event.status < 300 &&
        (event.request.method === "PUT" || event.request.method === "DELETE")
    ) {
        const match = reactionMutationPathPattern.exec(event.request.path)
        if (match?.[1]) state.trackedReactionMessageIds.add(match[1])
    }
}

interface PreparedHarnessWorld {
    readonly options: Record<string, unknown>
    readonly state: SandboxBotState
    readonly realWorld: fluxerlyTesting.TestWorld
    bindLogs(getLogs: () => readonly unknown[]): void
}

function prepareHarnessWorldOptions(rawOptions: Record<string, unknown> | undefined): PreparedHarnessWorld | undefined {
    if (typeof rawOptions !== "object" || rawOptions === null || Array.isArray(rawOptions)) return undefined
    const rawWorld = rawOptions.world
    if (rawWorld === undefined || rawWorld === false) return undefined
    const rawUser = rawOptions.user
    if (
        rawUser !== undefined &&
        (typeof rawUser !== "object" || rawUser === null || typeof (rawUser as { id?: unknown }).id !== "string")
    ) {
        return undefined
    }
    const botUserOverride = rawUser as fluxerlyTesting.WireUser | undefined

    let realWorld: fluxerlyTesting.TestWorld
    if (rawWorld === true) {
        realWorld = playgroundWorld(botUserOverride === undefined ? {} : { botUser: botUserOverride })
    } else if (isTestWorld(rawWorld)) {
        realWorld = rawWorld
    } else if (typeof rawWorld === "object" && rawWorld !== null && !Array.isArray(rawWorld)) {
        const keys = Object.keys(rawWorld)
        if (keys.some((key) => !supportedWorldOptionKeys.has(key))) return undefined
        const worldOpts = rawWorld as fluxerlyTesting.TestWorldOptions
        try {
            realWorld = playgroundWorld({
                ...worldOpts,
                ...(botUserOverride !== undefined && worldOpts.botUser === undefined
                    ? { botUser: botUserOverride }
                    : {}),
            })
        } catch {
            return undefined
        }
    } else {
        return undefined
    }

    let getLogs: () => readonly unknown[] = () => []
    const state: SandboxBotState = {
        rest: {
            respond: () => ({ remove: () => {} }),
            respondOnce: () => ({ remove: () => {} }),
        },
        world: realWorld,
        requestMeta: new WeakMap<object, RequestMeta>(),
        trackedReactionMessageIds: new Set<string>(),
        polls: new Map(),
        worldInstalledByHarness: true,
        completedSeq: 0,
    }
    const worldWrapper = Object.create(realWorld, {
        install: {
            value: (rest: SandboxTestRest, installOptions?: fluxerlyTesting.TestWorldInstallOptions) => {
                const trackedRest = wrapSandboxRest(rest, () => getLogs(), state)
                ;(state as { rest: SandboxTestRest }).rest = trackedRest
                return realWorld.install(rest as unknown as fluxerlyTesting.TestWorldRestTarget, {
                    ...installOptions,
                    onHandled: (event) => {
                        recordWorldHandled(state, event)
                        installOptions?.onHandled?.(event)
                    },
                })
            },
            enumerable: true,
        },
    }) as fluxerlyTesting.TestWorld

    return {
        options: { ...rawOptions, world: worldWrapper },
        state,
        realWorld,
        bindLogs: (fn) => {
            getLogs = fn
        },
    }
}

function findTrackedState(
    value: unknown,
    trackedStates: WeakMap<object, SandboxBotState>,
): SandboxBotState | undefined {
    let current: unknown = value
    while (typeof current === "object" && current !== null) {
        const found = trackedStates.get(current)
        if (found) return found
        current = Object.getPrototypeOf(current)
    }
    return undefined
}

function installDefaultSandboxFixtures(target: {
    readonly fixtures: DefaultTestBot["fixtures"]
    readonly rest: SandboxTestRest
    readonly world?: fluxerlyTesting.TestWorld
    logs(): readonly unknown[]
}): SandboxBotState {
    const requestMeta = new WeakMap<object, RequestMeta>()
    const trackedReactionMessageIds = new Set<string>()
    const worldInstalledByHarness = target.world !== undefined
    const world = target.world ?? playgroundWorld({ fixtures: target.fixtures })

    const state: SandboxBotState = {
        rest: target.rest,
        world,
        requestMeta,
        trackedReactionMessageIds,
        polls: new Map(),
        worldInstalledByHarness,
        completedSeq: 0,
    }
    const trackedRest = wrapSandboxRest(target.rest, () => target.logs(), state)
    ;(state as { rest: SandboxTestRest }).rest = trackedRest

    // When TestHarness already created and installed TestWorld routes (e.g. createTestBot({ world: true })),
    // avoid double-installing the 21 routes on top of the harness's registrations
    if (!worldInstalledByHarness) {
        world.install(target.rest, {
            statefulMessages: false,
            onHandled: (event) => recordWorldHandled(state, event),
        })
    }

    return state
}

function collectTurnDelta(
    slice: readonly unknown[],
    botName: string,
    state: SandboxBotState,
    requestLogs?: WeakMap<object, MatchedRestLog>,
    fallbackReplies?: readonly SandboxBotReply[],
): BotTurnDelta {
    const replies: SandboxBotReply[] = []
    const edits: SandboxMessageEdit[] = []
    const deletedIds: string[] = []

    for (const item of slice) {
        const req = item as Record<string, unknown>
        const meta = state.requestMeta.get(req)
        // Older SDKs only expose HTTP metadata through the installed world. Newer ones also confirm decoding
        const confirmed = "outcome" in req
        if (confirmed && req.outcome !== "success") continue
        if (meta?.status !== undefined && (meta.status < 200 || meta.status >= 300)) continue
        const sent = confirmed ? (req.sentMessage as fluxerlyTesting.WireMessage | undefined) : meta?.sentMessage
        if (sent) {
            replies.push(serializeReply(sent, botName, state, requestLogs?.get(req)?.requestId))
        } else if (
            !confirmed &&
            !meta?.handled &&
            fallbackReplies === undefined &&
            req.matched === false &&
            typeof req.method === "string" &&
            typeof req.path === "string" &&
            isMessageSendPath(req.method, req.path)
        ) {
            const [, , channelId] = req.path.split("/")
            const body = typeof req.body === "object" && req.body !== null ? (req.body as Record<string, unknown>) : {}
            replies.push(
                serializeReply(
                    {
                        id: state.world.fixtures.nextId(),
                        ...(channelId ? { channel_id: channelId } : {}),
                        content: typeof body.content === "string" ? normalizeMessageText(body.content) : "",
                        embeds: Array.isArray(body.embeds) ? body.embeds : [],
                    },
                    botName,
                    state,
                    requestLogs?.get(req)?.requestId,
                ),
            )
        }
        const edited = confirmed ? (req.editedMessage as fluxerlyTesting.WireMessage | undefined) : meta?.editedMessage
        if (edited) {
            const embeds = Array.isArray(edited.embeds)
                ? edited.embeds.map(serializeEmbed).filter((embed): embed is SandboxEmbed => embed !== undefined)
                : []
            edits.push({
                id: String(edited.id),
                ...(typeof edited.channel_id === "string" ? { channelId: edited.channel_id } : {}),
                content: typeof edited.content === "string" ? edited.content : "",
                embeds,
            })
        } else if (
            !confirmed &&
            !meta?.handled &&
            typeof req.method === "string" &&
            typeof req.path === "string" &&
            isMessageEditPath(req.method, req.path)
        ) {
            const [, , channelId, , messageId] = req.path.split("/")
            const stored = messageId ? state.world.messages.get(messageId) : undefined
            if (stored) {
                const embeds = Array.isArray(stored.embeds)
                    ? stored.embeds.map(serializeEmbed).filter((embed): embed is SandboxEmbed => embed !== undefined)
                    : []
                edits.push({
                    id: String(stored.id),
                    ...(typeof stored.channel_id === "string" ? { channelId: stored.channel_id } : {}),
                    content: typeof stored.content === "string" ? stored.content : "",
                    embeds,
                })
            } else {
                const body =
                    typeof req.body === "object" && req.body !== null ? (req.body as Record<string, unknown>) : {}
                if (messageId) {
                    const embeds = Array.isArray(body.embeds)
                        ? body.embeds.map(serializeEmbed).filter((embed): embed is SandboxEmbed => embed !== undefined)
                        : undefined
                    edits.push({
                        id: messageId,
                        ...(channelId ? { channelId } : {}),
                        ...(typeof body.content === "string" ? { content: normalizeMessageText(body.content) } : {}),
                        ...(embeds !== undefined ? { embeds } : {}),
                    })
                }
            }
        }
        if (meta?.deletedId) {
            deletedIds.push(meta.deletedId)
        } else if (
            meta?.handled &&
            req.method === "POST" &&
            typeof req.path === "string" &&
            /^\/channels\/[^/]+\/messages\/bulk-delete$/.test(req.path)
        ) {
            const ids = (req.body as { message_ids?: unknown } | undefined)?.message_ids
            if (Array.isArray(ids)) {
                for (const id of ids) {
                    if (typeof id !== "string" || state.world.messages.has(id)) continue
                    deletedIds.push(id)
                    state.trackedReactionMessageIds.delete(id)
                }
            }
        } else if (
            !meta?.handled &&
            typeof req.method === "string" &&
            typeof req.path === "string" &&
            isMessageDeletePath(req.method, req.path)
        ) {
            const [, , , , messageId] = req.path.split("/")
            if (messageId) {
                deletedIds.push(messageId)
                state.trackedReactionMessageIds.delete(messageId)
            }
        }
        if (!meta?.handled && (req.method === "PUT" || req.method === "DELETE") && typeof req.path === "string") {
            const match = reactionMutationPathPattern.exec(req.path)
            if (match?.[1]) state.trackedReactionMessageIds.add(match[1])
        }
    }

    // A close, a ban or a handler can change an earlier poll during any turn
    for (const [id, previous] of state.polls) {
        if (state.world.messages.get(id)?.poll === previous) continue
        const poll = messagePoll(state, id)
        if (poll) edits.push({ id, poll })
        else {
            state.polls.delete(id)
            if (!deletedIds.includes(id)) deletedIds.push(id)
        }
    }
    const finalReplies = replies.length > 0 ? replies : (fallbackReplies ?? [])
    return {
        replies: finalReplies,
        edits,
        deletedIds,
        reactions: snapshotAllReactions(state),
    }
}

function stripMessageMemberFields(
    member: fluxerlyTesting.WireMember,
): Omit<fluxerlyTesting.WireMember, "guild_id" | "user"> {
    const { guild_id: _, user: __, ...rest } = member
    return rest
}

function buildPersonaMessageOverrides(
    state: SandboxBotState,
    persona: SandboxPersona,
    channelId: string | undefined,
    timedOut: (until: string) => boolean,
): Record<string, unknown> {
    const target = resolvePersona(state.world, persona)
    const member = target.guildId ? state.world.members.get(target.user.id) : undefined
    const id = channelId ?? target.channelId
    requireChannel(state.world, persona, id, "send", timedOut)
    return {
        author: target.user,
        channel_id: id,
        guild_id: target.guildId,
        ...(member ? { member: stripMessageMemberFields(member) } : {}),
    }
}

function buildReactionEmojiWire(emoji: string): {
    readonly name: string
    readonly id?: string
    readonly animated?: boolean
} {
    const markupMatch = /^<(a)?:([A-Za-z0-9_-]{1,32}):(\d+)>$/.exec(emoji.trim())
    if (markupMatch) return { name: markupMatch[2]!, id: markupMatch[3]!, animated: markupMatch[1] === "a" }
    const customMatch = /^([A-Za-z0-9_-]{1,32}):(\d+)$/.exec(emoji.trim())
    if (customMatch) return { name: customMatch[1]!, id: customMatch[2]! }
    return { name: emoji }
}

function snapshotBotDiagnostics(bot: {
    readonly client: {
        diagnostics(): {
            readonly rest: {
                readonly activeRequests: number
                readonly queuedRequests: number
                readonly rateLimitHold: unknown
            }
            readonly gatewayRequests: { readonly activeRequests: number }
            readonly events: { readonly reactionCollectors: number; readonly messageCollectors: number }
        }
    }
    requests(): readonly unknown[]
    logs(): readonly unknown[]
    commands(): readonly unknown[]
}): { readonly key: string; readonly waitingOnCollector: boolean } {
    const diag = bot.client.diagnostics()
    const waitingOnCollector =
        (diag.events.reactionCollectors > 0 || diag.events.messageCollectors > 0) &&
        diag.rest.activeRequests === 0 &&
        diag.rest.queuedRequests === 0 &&
        diag.rest.rateLimitHold === null &&
        diag.gatewayRequests.activeRequests === 0
    return {
        key: `${bot.requests().length}:${bot.logs().length}:${bot.commands().length}:${diag.events.reactionCollectors}:${diag.events.messageCollectors}`,
        waitingOnCollector,
    }
}

interface SandboxTestBotLike {
    readonly client: {
        readonly state: string
        readonly members: Pick<DefaultTestBot["client"]["members"], "timeoutState">
        diagnostics(): {
            readonly rest: {
                readonly activeRequests: number
                readonly queuedRequests: number
                readonly rateLimitHold: unknown
            }
            readonly gatewayRequests: { readonly activeRequests: number }
            readonly events: { readonly reactionCollectors: number; readonly messageCollectors: number }
        }
    }
    readonly fixtures: DefaultTestBot["fixtures"]
    readonly rest: SandboxTestRest
    requests(): readonly { readonly method: string; readonly path: string }[]
    logs(): readonly unknown[]
    commands(): readonly unknown[]
    counters(): { readonly resumes: number; readonly reconnects: number; readonly handlerFailures: number }
    failures(): readonly unknown[]
}

function withDebugLogging<T extends Record<string, unknown>>(options: T): T {
    const existing = options.logging
    return {
        ...options,
        logging: {
            level: "debug",
            ...(typeof existing === "object" && existing !== null ? (existing as Record<string, unknown>) : {}),
        },
    }
}

function createBotHandle(adapter: {
    readonly kind: "default" | "effect"
    readonly bot: SandboxTestBotLike
    readonly state: SandboxBotState
    readonly canSay: boolean
    readonly emitMessages?: boolean
    readonly manualClock?: boolean
    advance?(ms: number): Promise<void>
    emit(type: string, payload: unknown): Promise<void> | void
    replay(events: readonly fluxerlyTesting.TestReplayEvent[]): Promise<void>
    idle(timeoutMs: number): Promise<void>
    disconnect(code: number): Promise<void> | void
    dispose(): Promise<void>
    sayFallback?(
        content: string,
        overrides: Record<string, unknown>,
        persona: SandboxPersona,
    ): Promise<readonly unknown[]>
}): ActiveBotHandle {
    const { bot, state } = adapter
    // Older SDKs compute timeout expiry on the wall clock, even when cooldowns use simulated time
    const timedOut = (until: string) =>
        typeof state.world.permissionsFor === "function"
            ? bot.client.members.timeoutState({ communicationDisabledUntil: until }) === "active"
            : Date.parse(until) > Date.now()
    const botName = bot.fixtures.botUser().username ?? "fluxerly-bot"
    const countSends = () => bot.requests().filter((req) => isMessageSendPath(req.method, req.path)).length

    const deltaSince = (before: number) => {
        const requests = bot.requests()
        return collectTurnDelta(
            requests.slice(before),
            botName,
            state,
            matchRestRequestLogs(bot.logs(), requests, state),
        )
    }
    let clockMs = 0
    const advance = async (ms: number) => {
        await adapter.advance?.(ms)
        clockMs += ms
    }
    const settle = async () => {
        if (!adapter.manualClock)
            return waitForBotSettle(
                () => adapter.idle(8_000),
                () => snapshotBotDiagnostics(bot),
            )
        // With a manual clock, waiting for idle before advancing a rate-limit retry would deadlock
        await advance(0)
        for (let step = 0; step < 12; step++) {
            const hold = bot.client.diagnostics().rest.rateLimitHold as { waitMs: number } | null
            if (!hold) return
            await advance(Math.max(1, hold.waitMs + 10))
        }
        throw new Error("The simulated bot reached its retry limit")
    }
    return {
        kind: adapter.kind,
        botName,
        canSay: adapter.canSay,
        rest: state.rest,
        state,
        totalSendCount: countSends,
        handlerFailures: () => bot.counters().handlerFailures,
        async perform(action) {
            const beforeReqs = bot.requests().length
            if (action.type === "clock") {
                if (!adapter.advance) throw new Error("This bot uses a real clock")
                if (!Number.isSafeInteger(action.ms) || action.ms <= 0 || action.ms > 86_400_000)
                    throw new Error("Choose a clock jump between one millisecond and one day")
                await advance(action.ms)
                await settle()
                return deltaSince(beforeReqs)
            }
            if (action.type === "emit") {
                const actor = resolvePersona(state.world, action.persona ?? "member")
                const member = state.world.members.get(actor.user.id)
                if (
                    action.event !== "GUILD_MEMBER_ADD" ||
                    !member ||
                    !actor.guildId ||
                    state.world.bans.has(actor.user.id)
                )
                    throw new Error("Choose a community member to simulate joining")
                await adapter.emit("GUILD_MEMBER_ADD", member)
                await settle()
                return deltaSince(beforeReqs)
            }
            const { content, persona = "owner", channelId } = action
            const overrides = buildPersonaMessageOverrides(state, persona, channelId, timedOut)
            if (adapter.emitMessages || !adapter.sayFallback) {
                const rawMsg = bot.fixtures.message({ ...overrides, content: normalizeMessageText(content) })
                const wireMsg =
                    rawMsg.guild_id === undefined
                        ? (() => {
                              const { guild_id: _, ...dmMessage } = rawMsg
                              return dmMessage
                          })()
                        : rawMsg
                state.world.messages.set(wireMsg.id, wireMsg)
                await adapter.emit("MESSAGE_CREATE", wireMsg)
                await settle()
                return { ...deltaSince(beforeReqs), inputId: wireMsg.id }
            }
            const beforeSendCount = countSends()
            const rawReplies = await adapter.sayFallback(content, overrides, persona)
            const allReqs = bot.requests()
            const slice = allReqs.slice(beforeReqs)
            const logMatches = matchRestRequestLogs(bot.logs(), allReqs, state)
            const sendRequests = slice.filter((req) => isMessageSendPath(req.method, req.path))
            const isFailedSend = (req: object | undefined, offset: number) => {
                if (req && "outcome" in req) return req.outcome !== "success"
                if (rejectedSendIndexes.has(beforeSendCount + offset)) return true
                const status = req ? state.requestMeta.get(req)?.status : undefined
                return status !== undefined && (status < 200 || status >= 300)
            }
            const acceptedSendRequestIds = sendRequests
                .filter((req, offset) => !isFailedSend(req, offset))
                .map((req) => logMatches.get(req)?.requestId)
            const fallbackReplies = rawReplies
                .filter(
                    (_message, offset) =>
                        rawReplies.length !== sendRequests.length || !isFailedSend(sendRequests[offset], offset),
                )
                .map((message, idx) => serializeReply(message, botName, state, acceptedSendRequestIds[idx]))
            return collectTurnDelta(slice, botName, state, logMatches, fallbackReplies)
        },
        async interact(request) {
            const beforeReqs = bot.requests().length
            const { messageId, persona = "owner" } = request
            const target = resolvePersona(state.world, persona)
            const storedMessage = state.world.messages.get(messageId)
            const channelId = request.type === "react" ? request.channelId : undefined
            if (channelId && storedMessage && channelId !== storedMessage.channel_id)
                throw new Error("Choose a message from that channel")
            const resolvedChannelId = storedMessage?.channel_id ?? channelId ?? target.channelId
            requireChannel(
                state.world,
                persona,
                resolvedChannelId,
                request.type === "react" ? "react" : "read",
                timedOut,
            )
            if (request.type === "vote") {
                const { answerIds } = request
                const poll = state.polls.get(messageId)
                if (!poll || poll.anonymous_voting || poll.results_visibility !== 0)
                    throw new Error("Voting is available on public polls")
                const events = state.world.vote(messageId, answerIds, { persona })
                if (state.world.syncGateway) await settle()
                else
                    await waitForBotSettle(
                        () => adapter.replay(events),
                        () => snapshotBotDiagnostics(bot),
                    )
                return deltaSince(beforeReqs)
            }
            const { emoji, action } = request
            const inDm = state.world.dmChannels.has(resolvedChannelId)
            const resolvedGuildId = inDm
                ? undefined
                : (storedMessage?.guild_id ?? target.guildId ?? state.world.guild.id)
            const resolvedMember = resolvedGuildId === undefined ? undefined : state.world.members.get(target.user.id)
            const eventType = action === "add" ? "MESSAGE_REACTION_ADD" : "MESSAGE_REACTION_REMOVE"
            await adapter.emit(eventType, {
                user_id: target.user.id,
                channel_id: resolvedChannelId,
                message_id: messageId,
                emoji: buildReactionEmojiWire(emoji),
                ...(resolvedGuildId !== undefined
                    ? { guild_id: resolvedGuildId, ...(resolvedMember ? { member: resolvedMember } : {}) }
                    : {}),
            })
            state.trackedReactionMessageIds.add(messageId)
            state.world.recordReaction(messageId, emoji, target.user.id, action)
            await settle()
            return deltaSince(beforeReqs)
        },
        async disconnect() {
            const before = bot.counters()
            await adapter.disconnect(4000)
            if (adapter.manualClock) await advance(5_000)
            await waitForGatewayRecovery(
                () => bot.client.state,
                () => bot.counters(),
                before.resumes,
                before.reconnects,
            )
            await adapter.idle(5_000)
        },
        telemetry() {
            const telemetry = collectTelemetry(
                {
                    logs: () => bot.logs(),
                    requests: () => bot.requests(),
                    commands: () => bot.commands(),
                    counters: () => bot.counters() as unknown as Record<string, unknown>,
                },
                state,
            )
            return { ...telemetry, world: snapshotWorld(state.world, !!adapter.advance, clockMs, timedOut) }
        },
        async dispose() {
            // Read failures so UnhandledTestFailuresError does not disrupt sandbox teardown
            bot.failures()
            await adapter.dispose()
        },
    }
}

const replayOptions = { skipIgnored: true, settleEach: false, timeoutMs: 8_000 }

function wrapDefaultTestBot(bot: DefaultTestBot, existingState?: SandboxBotState, setup?: BootSetup): ActiveBotHandle {
    const state = existingState ?? installDefaultSandboxFixtures(bot)
    return createBotHandle({
        kind: "default",
        bot,
        state,
        canSay: typeof bot.say === "function",
        emitMessages: !!setup,
        ...(setup?.clock && { manualClock: true, advance: (ms: number) => bot.advance(ms) }),
        emit: (type, payload) => {
            bot.emit(type, payload)
        },
        replay: (events) => bot.replay(events, replayOptions),
        idle: (timeoutMs) => bot.idle({ timeoutMs }),
        disconnect: (code) => {
            bot.disconnect({ code })
        },
        dispose: () => bot.shutdown(),
        sayFallback: (content, overrides, persona) =>
            state.worldInstalledByHarness
                ? bot.say(content, { persona, message: { channel_id: String(overrides.channel_id) }, timeoutMs: 8_000 })
                : bot.say(content, { message: overrides, timeoutMs: 8_000 }),
    })
}

function prepareBot(setup: BootSetup) {
    const prepared = prepareHarnessWorldOptions(setup.options)
    if (!prepared) throw new Error("Cannot initialize the simulated community")
    const options = withDebugLogging({
        ...prepared.options,
        ...(setup.clock ? { heartbeatIntervalMs: 86_400_000 } : {}),
    })
    return { ...prepared, options }
}

async function bootDefaultBot(setup: BootSetup, trackedBots: DefaultTestBot[]): Promise<ActiveBotHandle> {
    const prepared = prepareBot(setup)
    const bot = fluxerlyTesting.createTestBot<undefined>({
        ...prepared.options,
        ...(setup.clock && { clock: "manual" }),
    } as never)
    trackedBots.push(bot)
    prepared.bindLogs(() => bot.logs())
    await setup.rest?.(prepared.state.rest, prepared.realWorld)
    await bot.ready()
    return wrapDefaultTestBot(bot, prepared.state, setup)
}

async function bootEffectBot(setup: BootSetup): Promise<ActiveBotHandle> {
    const scope = Scope.makeUnsafe()
    const simClock = setup.clock ? createSimulatedEffectClock(Effect, Duration) : undefined
    const run = <A>(task: Effect.Effect<A, unknown>) =>
        Effect.runPromise(simClock ? Effect.provideService(task, Clock.Clock, simClock.clock) : task)
    const dispose = async () => {
        try {
            await run(Scope.close(scope, Exit.void))
        } finally {
            simClock?.dispose()
        }
    }
    try {
        const prepared = prepareBot(setup)
        const bot: fluxerlyEffectTesting.TestBot = await run(
            fluxerlyEffectTesting
                .createTestBot<undefined>(prepared.options as never)
                .pipe(Scope.provide(scope)) as unknown as Effect.Effect<fluxerlyEffectTesting.TestBot, unknown>,
        )
        prepared.bindLogs(() => bot.logs())
        await setup.rest?.(prepared.state.rest, prepared.realWorld)
        await run(bot.ready())
        return createBotHandle({
            kind: "effect",
            bot,
            state: prepared.state,
            canSay: true,
            emitMessages: true,
            emit: (type, payload) => run(bot.emit(type, payload)),
            replay: (events) => run(bot.replay(events, replayOptions)),
            idle: (timeoutMs) => run(bot.idle({ timeoutMs })),
            disconnect: (code) => run(bot.disconnect({ code })),
            dispose,
            ...(simClock && {
                advance: (ms: number) =>
                    simClock.advance(ms, () =>
                        waitForBotSettle(
                            () => run(bot.idle({ timeoutMs: 8_000 })),
                            () => snapshotBotDiagnostics(bot),
                        ),
                    ),
            }),
        })
    } catch (error) {
        await dispose().catch(() => {})
        throw error
    }
}

function isTestClientLike(value: unknown): value is DefaultTestClient {
    return (
        typeof value === "object" &&
        value !== null &&
        typeof (value as { ready?: unknown }).ready === "function" &&
        typeof (value as { shutdown?: unknown }).shutdown === "function" &&
        typeof (value as { rest?: unknown }).rest === "object"
    )
}

function isBotConfigLike(value: unknown): value is Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false
    const record = value as Record<string, unknown>
    return "commands" in record || "events" in record || "setup" in record || "cache" in record
}

async function disposeBots(bots: readonly DefaultTestBot[], extra?: ActiveBotHandle): Promise<void> {
    if (extra) {
        try {
            await extra.dispose()
        } catch {
            // Ignore shutdown errors from superseded runs
        }
    }
    for (const bot of bots) {
        try {
            bot.failures()
            await bot.shutdown()
        } catch {
            // Ignore already-shut-down bots
        }
    }
}

function sanitizeRunBotOptions(options: unknown): Record<string, unknown> {
    if (typeof options !== "object" || options === null || Array.isArray(options)) return {}
    const cleaned: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(options as Record<string, unknown>)) {
        if (
            key === "token" ||
            key === "signal" ||
            key === "processSignals" ||
            key === "reportFailure" ||
            key === "drainMs"
        )
            continue
        cleaned[key] = value
    }
    return cleaned
}

async function handleRun(runId: number, code: string, mode: SandboxMode): Promise<void> {
    latestRunId = runId
    const isStale = () => runId !== latestRunId
    runConsoleCount = 0
    await disposeActive()
    if (isStale()) return
    rejectedSendIndexes = new Set<number>()
    let compileMs = 0

    // Replace import.meta.main so starter snippets pasted from docs never try to open a real network socket
    const prepared = code.replaceAll("import.meta.main", "false")

    let compiled: string
    const compileStart = performance.now()
    try {
        if (lastCompiledSource === prepared && lastCompiledCode !== undefined) {
            compiled = lastCompiledCode
        } else {
            compiled = transform(prepared, {
                transforms: ["typescript", "imports"],
                disableESTransforms: true,
            }).code
            lastCompiledSource = prepared
            lastCompiledCode = compiled
        }
        compileMs = Math.round((performance.now() - compileStart) * 10) / 10
    } catch (error) {
        compileMs = Math.round((performance.now() - compileStart) * 10) / 10
        if (isStale()) return
        post({
            type: "runResult",
            runId,
            ok: false,
            compileMs,
            runMs: 0,
            interactive: false,
            botName: "fluxerly-bot",
            telemetry: emptyTelemetry(),
            error: serializeError(error),
        })
        return
    }

    const trackedBots: DefaultTestBot[] = []
    const trackedStates = new WeakMap<object, SandboxBotState>()
    let usedEffectImport = false
    let usedDefaultImport = false
    let capturedRunBotOptions: Record<string, unknown> | undefined
    let capturedEffectRunBotOptions: Record<string, unknown> | undefined

    const sandboxFluxerly: Readonly<Record<string, unknown>> = Object.freeze<Record<string, unknown>>({
        ...(fluxerly as Record<string, unknown>),
        runBot: (options: Record<string, unknown>) => {
            capturedRunBotOptions = sanitizeRunBotOptions(options)
            return Promise.resolve({
                isOk: () => true,
                isErr: () => false,
                value: undefined,
            })
        },
    })

    const sandboxFluxerlyEffect: Readonly<Record<string, unknown>> = Object.freeze<Record<string, unknown>>({
        ...(fluxerlyEffect as Record<string, unknown>),
        runBot: (options: Record<string, unknown>) => {
            capturedEffectRunBotOptions = sanitizeRunBotOptions(options)
            return Effect.void
        },
    })

    const wrapCreatedTestHarness = <
        T extends {
            readonly fixtures: DefaultTestBot["fixtures"]
            readonly rest: SandboxTestRest
            readonly world?: fluxerlyTesting.TestWorld
            logs(): readonly unknown[]
        },
    >(
        bot: T,
        prepared: PreparedHarnessWorld | undefined,
    ): T => {
        let state: SandboxBotState
        if (prepared) {
            prepared.bindLogs(() => bot.logs())
            state = prepared.state
        } else {
            state = installDefaultSandboxFixtures(bot)
        }
        const wrapped = Object.freeze(
            Object.defineProperties(
                {},
                {
                    ...Object.getOwnPropertyDescriptors(bot),
                    rest: { value: state.rest, enumerable: true, configurable: false, writable: false },
                    ...(prepared
                        ? {
                              world: {
                                  value: prepared.realWorld,
                                  enumerable: true,
                                  configurable: false,
                                  writable: false,
                              },
                          }
                        : {}),
                },
            ),
        ) as T
        trackedStates.set(bot, state)
        trackedStates.set(wrapped, state)
        trackedBots.push(bot as unknown as DefaultTestBot)
        return wrapped
    }

    const sandboxTesting: Readonly<Record<string, unknown>> = Object.freeze<Record<string, unknown>>({
        ...(fluxerlyTesting as Record<string, unknown>),
        createTestBot: (options: Record<string, unknown> | undefined) => {
            const prepared = prepareHarnessWorldOptions(options)
            const bot = fluxerlyTesting.createTestBot<undefined>(
                withDebugLogging(prepared?.options ?? options ?? {}) as never,
            )
            return wrapCreatedTestHarness(bot, prepared)
        },
        createTestClient: (options: Record<string, unknown> | undefined) => {
            const prepared = prepareHarnessWorldOptions(options)
            const client = fluxerlyTesting.createTestClient<undefined>(
                withDebugLogging(prepared?.options ?? options ?? {}) as never,
            )
            return wrapCreatedTestHarness(client, prepared)
        },
    })

    const nodeTestRunner = createNodeTestRunner((level, text) => emitConsole(level, [text], runId))

    const moduleMap = new Map<string, unknown>([
        ["@neontechspace/fluxerly", sandboxFluxerly as unknown],
        ["@neontechspace/fluxerly/testing", sandboxTesting as unknown],
        ["@neontechspace/fluxerly/effect", sandboxFluxerlyEffect as unknown],
        ["@neontechspace/fluxerly/effect/testing", fluxerlyEffectTesting as unknown],
        ["effect", effectModules],
        ...effectModuleAliases,
        ["node:timers/promises", nodeTimersPromises],
        ["node:assert/strict", nodeAssertStrictModule],
        ["node:assert", nodeAssertStrictModule],
        ["node:test", nodeTestRunner.module],
    ])

    const sandboxRequire = (specifier: string): unknown => {
        if (
            specifier === "@neontechspace/fluxerly/effect" ||
            specifier === "@neontechspace/fluxerly/effect/testing" ||
            specifier === "effect" ||
            specifier.startsWith("effect/")
        ) {
            usedEffectImport = true
        } else if (specifier === "@neontechspace/fluxerly" || specifier === "@neontechspace/fluxerly/testing") {
            usedDefaultImport = true
        }
        if (moduleMap.has(specifier)) return moduleMap.get(specifier)
        throw new Error(
            `Module "${specifier}" is not available in the offline browser sandbox. Supported imports: @neontechspace/fluxerly, @neontechspace/fluxerly/testing, @neontechspace/fluxerly/effect, @neontechspace/fluxerly/effect/testing, effect, node:test, node:assert/strict, node:timers/promises`,
        )
    }

    const sandboxConsole = {
        log: (...args: unknown[]) => emitConsole("log", args, runId),
        info: (...args: unknown[]) => emitConsole("info", args, runId),
        warn: (...args: unknown[]) => emitConsole("warn", args, runId),
        error: (...args: unknown[]) => emitConsole("error", args, runId),
        dir: (...args: unknown[]) => emitConsole("log", args, runId),
    }

    const mod: { exports: Record<string, unknown> } = { exports: {} }
    const execStart = performance.now()
    let nextHandle: ActiveBotHandle | undefined
    try {
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
            ...args: string[]
        ) => (
            req: (id: string) => unknown,
            exp: Record<string, unknown>,
            m: { exports: Record<string, unknown> },
            con: typeof sandboxConsole,
        ) => Promise<void>
        const fn = new AsyncFunction("require", "exports", "module", "console", compiled)
        await fn(sandboxRequire, mod.exports, mod, sandboxConsole)
        const testsPassed = nodeTestRunner.count() > 0 ? await nodeTestRunner.runAll() : 0
        if (isStale()) {
            await disposeBots(trackedBots)
            return
        }

        const candidate = mod.exports.default ?? mod.exports.bot
        if (isTestClientLike(candidate)) {
            await candidate.ready()
            nextHandle = wrapDefaultTestBot(candidate as DefaultTestBot, findTrackedState(candidate, trackedStates))
        } else if (isBotConfigLike(candidate)) {
            const hasEffectSourceImport =
                /\b(?:from\s*|import\s*\()["'](?:effect(?:\/[^"']*)?|@neontechspace\/fluxerly\/effect(?:\/[^"']*)?)["']/.test(
                    prepared,
                )
            const hasDefaultSourceImport =
                /\b(?:from\s*|import\s*\()["']@neontechspace\/fluxerly(?:\/testing)?["']/.test(prepared)
            const shouldBootEffect =
                usedEffectImport ||
                (!usedDefaultImport &&
                    (hasEffectSourceImport ? true : hasDefaultSourceImport ? false : mode === "effect"))
            const setup = await resolvePlaygroundSetup(candidate, mod.exports)
            nextHandle = shouldBootEffect ? await bootEffectBot(setup) : await bootDefaultBot(setup, trackedBots)
        } else if (capturedEffectRunBotOptions !== undefined) {
            nextHandle = await bootEffectBot(await resolvePlaygroundSetup(capturedEffectRunBotOptions, mod.exports))
        } else if (capturedRunBotOptions !== undefined) {
            nextHandle = await bootDefaultBot(
                await resolvePlaygroundSetup(capturedRunBotOptions, mod.exports),
                trackedBots,
            )
        } else if (testsPassed === 0 && trackedBots.length > 0) {
            const lastBot = trackedBots[trackedBots.length - 1]!
            try {
                await lastBot.ready()
            } catch {
                // Already shut down by user script; keep telemetry readable
            }
            nextHandle = wrapDefaultTestBot(lastBot, trackedStates.get(lastBot))
        }

        if (isStale()) {
            await disposeBots(trackedBots, nextHandle)
            return
        }

        activeHandle = nextHandle
        const replies = activeHandle ? seededReplies(activeHandle) : []
        const runMs = Math.round((performance.now() - execStart) * 10) / 10
        post({
            type: "runResult",
            runId,
            ok: true,
            compileMs,
            runMs,
            interactive: Boolean(activeHandle?.canSay),
            replies,
            botName: activeHandle?.botName ?? "fluxerly-bot",
            telemetry: activeHandle ? activeHandle.telemetry() : emptyTelemetry(),
        })
    } catch (error) {
        const lastTracked = trackedBots.length > 0 ? trackedBots[trackedBots.length - 1]! : undefined
        const telemetry = nextHandle
            ? nextHandle.telemetry()
            : lastTracked
              ? wrapDefaultTestBot(lastTracked, trackedStates.get(lastTracked)).telemetry()
              : emptyTelemetry()
        await disposeBots(trackedBots, nextHandle)
        if (isStale()) return
        const runMs = Math.round((performance.now() - execStart) * 10) / 10
        post({
            type: "runResult",
            runId,
            ok: false,
            compileMs,
            runMs,
            interactive: false,
            botName: "fluxerly-bot",
            telemetry,
            error: serializeError(error),
        })
    }
}

async function handleAction(request: BotAction): Promise<void> {
    const { requestId } = request
    const handle = activeHandle
    if (!handle) {
        post({
            type: "sayResult",
            requestId,
            ok: false,
            durationMs: 0,
            replies: [],
            armedFault: null,
            telemetry: emptyTelemetry(),
            error: {
                name: "SandboxError",
                message: "No active bot is running. Export a defineBot config or click Run first",
            },
        })
        return
    }
    const start = performance.now()
    try {
        const failures = handle.handlerFailures()
        const delta = await handle.perform(request)
        if (activeHandle !== handle) return
        const durationMs = Math.round((performance.now() - start) * 10) / 10
        post({
            type: "sayResult",
            requestId,
            ok: true,
            // A handler can send successfully and then throw. Preserve delivered messages for inspection
            // while refusing to certify or replay that turn, even if an application error hook handled it
            handlerFailed: handle.handlerFailures() > failures,
            durationMs,
            ...(delta.inputId && { inputId: delta.inputId }),
            replies: delta.replies,
            edits: delta.edits,
            deletedIds: delta.deletedIds,
            reactions: delta.reactions,
            armedFault: currentArmedFault(),
            telemetry: handle.telemetry(),
        })
    } catch (error) {
        if (activeHandle !== handle) return
        const durationMs = Math.round((performance.now() - start) * 10) / 10
        post({
            type: "sayResult",
            requestId,
            ok: false,
            durationMs,
            replies: [],
            reactions: snapshotAllReactions(handle.state),
            armedFault: currentArmedFault(),
            telemetry: handle.telemetry(),
            error: serializeError(error),
        })
    }
}

async function handleInteraction(request: Interaction): Promise<void> {
    const { requestId } = request
    const type = request.type === "vote" ? "voteResult" : "reactResult"
    const handle = activeHandle
    if (!handle) {
        post({
            type,
            requestId,
            ok: false,
            durationMs: 0,
            replies: [],
            edits: [],
            deletedIds: [],
            reactions: {},
            armedFault: null,
            telemetry: emptyTelemetry(),
            error: { name: "SandboxError", message: "No active bot is running" },
        })
        return
    }
    const start = performance.now()
    try {
        const failures = handle.handlerFailures()
        const delta = await handle.interact(request)
        if (activeHandle !== handle) return
        const durationMs = Math.round((performance.now() - start) * 10) / 10
        post({
            type,
            requestId,
            ok: true,
            handlerFailed: handle.handlerFailures() > failures,
            durationMs,
            replies: delta.replies,
            edits: delta.edits,
            deletedIds: delta.deletedIds,
            reactions: delta.reactions,
            armedFault: currentArmedFault(),
            telemetry: handle.telemetry(),
        })
    } catch (error) {
        if (activeHandle !== handle) return
        const durationMs = Math.round((performance.now() - start) * 10) / 10
        post({
            type,
            requestId,
            ok: false,
            durationMs,
            ...collectTurnDelta([], handle.botName, handle.state),
            armedFault: currentArmedFault(),
            telemetry: handle.telemetry(),
            error: serializeError(error),
        })
    }
}

async function handleFault(requestId: number, fault: SandboxFaultKind): Promise<void> {
    const handle = activeHandle
    if (!handle) {
        post({
            type: "faultResult",
            requestId,
            ok: false,
            fault,
            note: "No active bot is running",
            telemetry: emptyTelemetry(),
        })
        return
    }
    try {
        if (fault === "disconnect") {
            await handle.disconnect()
            if (activeHandle !== handle) return
            post({
                type: "faultResult",
                requestId,
                ok: true,
                fault,
                note: "Dropped shard 0 with close code 4000. Fluxerly reconnected",
                telemetry: handle.telemetry(),
            })
            return
        }

        activeFault?.route.remove()
        const route = handle.rest.respondOnce("POST /channels/:id/messages", (request) => {
            if (activeFault?.route === route) activeFault = undefined
            // Use the unsliced REST count so rejected indexes stay aligned with say() after 80+ requests
            const sendCount = handle.totalSendCount()
            if (sendCount > 0) rejectedSendIndexes.add(sendCount - 1)
            if (fault === "429") {
                const body = { code: "RATE_LIMITED", message: "You are being rate limited", retry_after: 0.35 }
                handle.state.requestMeta.set(request, {
                    status: 429,
                    faultInjected: true,
                    responseBody: safeJsonPretty(body),
                })
                return {
                    status: 429,
                    headers: { "retry-after": "0.35" },
                    body,
                }
            }
            const body = { code: "MISSING_PERMISSIONS", message: "Missing Permissions" }
            handle.state.requestMeta.set(request, {
                status: 403,
                faultInjected: true,
                responseBody: safeJsonPretty(body),
            })
            return {
                status: 403,
                body,
            }
        })
        activeFault = { fault, route }

        const note =
            fault === "429"
                ? "Armed next reply with HTTP 429 (Retry-After: 0.35s). Send a command to watch automatic rate-limit recovery"
                : "Armed next reply with HTTP 403 Missing Permissions. Send a command to inspect the typed Result error"

        post({
            type: "faultResult",
            requestId,
            ok: true,
            fault,
            note,
            telemetry: handle.telemetry(),
        })
    } catch (error) {
        if (activeHandle !== handle) return
        post({
            type: "faultResult",
            requestId,
            ok: false,
            fault,
            note: "Failed to inject fault",
            telemetry: handle.telemetry(),
            error: serializeError(error),
        })
    }
}

function handleClearFault(requestId: number): void {
    activeFault?.route.remove()
    activeFault = undefined
    post({
        type: "faultCleared",
        requestId,
        note: "Cleared armed HTTP fault responder",
        telemetry: activeHandle ? activeHandle.telemetry() : emptyTelemetry(),
    })
}

globalThis.addEventListener("message", (event: MessageEvent<ParentToSandboxMessage>) => {
    if (!isWorkerScope && event.source !== undefined && event.source !== globalThis.parent) return
    const data = event.data
    if (!data || typeof data !== "object") return
    if (data.type === "run") {
        void handleRun(data.runId, data.code, data.mode)
    } else if (data.type === "say" || data.type === "emit" || data.type === "clock") {
        void handleAction(data)
    } else if (data.type === "react" || data.type === "vote") {
        void handleInteraction(data)
    } else if (data.type === "fault") {
        void handleFault(data.requestId, data.fault)
    } else if (data.type === "clearFault") {
        handleClearFault(data.requestId)
    } else if (data.type === "dispose") {
        latestRunId += 1
        void disposeActive()
    }
})

post({
    type: "booted",
    bootMs: Math.round(isWorkerScope ? performance.now() : performance.now() - processStartMs),
    sdkVersion: sdkMeta.version,
})
