// Isolated iframe runtime for the Fluxerly.js browser SDK sandbox.
// Runs the real @neontechspace/fluxerly SDK and createTestBot in memory with zero network access
import "./shims/install-globals"
import { sdkMeta, setProcessOutputListener } from "./shims/install-globals"
import { createNodeTestRunner, nodeAssertStrictModule } from "./shims/node-test-assert"
import * as nodeTimersPromises from "./shims/node-timers-promises"
import { inspect } from "./shims/node-util"
import * as fluxerly from "../../../sdk/dist/index.js"
import * as fluxerlyTesting from "../../../sdk/dist/testing.js"
import * as fluxerlyEffect from "../../../sdk/dist/effect.js"
import * as fluxerlyEffectTesting from "../../../sdk/dist/effect-testing.js"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import * as Scope from "effect/Scope"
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
    SandboxReaction,
    SandboxRestEntry,
    SandboxTelemetry,
    SandboxToParentMessage,
    SandboxValidationError,
} from "./protocol"

const bootStart = performance.now()

const effectNamespace = Object.freeze({
    Cause,
    Context,
    Duration,
    Effect,
    Exit,
    Layer,
    Schedule,
    Scope,
})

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
}

const maxConsoleEntriesPerRun = 100
const maxConsoleLineChars = 2_000
const maxPrettyJsonChars = 16_384

type DefaultTestBot = ReturnType<typeof fluxerlyTesting.createTestBot>
type DefaultTestClient = ReturnType<typeof fluxerlyTesting.createTestClient>
type EchoedWireMessage = Omit<fluxerlyTesting.WireMessage, "guild_id">

interface RequestMeta {
    readonly status: number
    readonly faultInjected: boolean
    readonly responseBody?: string
    readonly sentMessage?: EchoedWireMessage
    readonly editedMessage?: EchoedWireMessage
    readonly deletedId?: string
}

interface PersonaFixture {
    readonly user: fluxerlyTesting.WireUser
    readonly member?: fluxerlyTesting.WireMember
    readonly channelId: string
    readonly guildId?: string
}

interface ReactionBucket {
    bot: boolean
    readonly users: Set<string>
}

interface SandboxBotState {
    readonly requestMeta: WeakMap<object, RequestMeta>
    readonly sentMessagesById: Map<string, EchoedWireMessage>
    readonly reactionsByMessage: Map<string, Map<string, ReactionBucket>>
    readonly personas: Record<SandboxPersona, PersonaFixture>
    readonly usesEchoResponders: boolean
}

interface BotTurnDelta {
    readonly replies: readonly SandboxBotReply[]
    readonly edits: readonly SandboxMessageEdit[]
    readonly deletedIds: readonly string[]
    readonly reactions: Readonly<Record<string, readonly SandboxReaction[]>>
}

interface ActiveBotHandle {
    readonly kind: "default" | "effect"
    readonly botName: string
    readonly canSay: boolean
    readonly rest: DefaultTestBot["rest"]
    readonly state: SandboxBotState
    totalSendCount(): number
    say(content: string, persona: SandboxPersona): Promise<BotTurnDelta>
    react(messageId: string, channelId: string | undefined, emoji: string, action: "add" | "remove", persona: SandboxPersona): Promise<BotTurnDelta>
    disconnect(): Promise<void>
    telemetry(): SandboxTelemetry
    dispose(): Promise<void>
}

let activeHandle: ActiveBotHandle | undefined
let activeFaultRoute: { remove(): void } | undefined
let latestRunId = 0
let runConsoleCount = 0
let consoleSeq = 1
let runStartMs = performance.now()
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
                timeMs: Math.round((performance.now() - runStartMs) * 10) / 10,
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
            timeMs: Math.round((performance.now() - runStartMs) * 10) / 10,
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
            restRetries: 0,
            rateLimitWaits: 0,
            reconnects: 0,
            resumes: 0,
            commandRejections: 0,
            handlerFailures: 0,
        },
        failures: 0,
    }
}

function safeJsonPreview(value: unknown): string | undefined {
    if (value === undefined) return undefined
    try {
        const text = JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item))
        return text.length > 260 ? `${text.slice(0, 257)}...` : text
    } catch {
        return inspect(value, { depth: 2 })
    }
}

function safeJsonPretty(value: unknown): string | undefined {
    if (value === undefined) return undefined
    try {
        const text = JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item), 2)
        if (text === undefined) return undefined
        return text.length > maxPrettyJsonChars ? `${text.slice(0, maxPrettyJsonChars - 16)}\n... (truncated)` : text
    } catch {
        const raw = inspect(value, { depth: 4 })
        return raw.length > maxPrettyJsonChars ? `${raw.slice(0, maxPrettyJsonChars - 16)}\n... (truncated)` : raw
    }
}

function normalizeMessageText(text: string): string {
    return text.replaceAll("\f", "").replaceAll("\u202e", "").trim()
}

function decodeEmojiSegment(segment: string): string {
    try {
        return decodeURIComponent(segment)
    } catch {
        return segment
    }
}

function echoedEmbed(embed: unknown): unknown {
    if (typeof embed !== "object" || embed === null) return embed
    const object = (value: unknown, defaults: object) =>
        typeof value === "object" && value !== null ? { ...defaults, ...value } : value
    const { image, thumbnail, fields, ...rest } = embed as Record<string, unknown>
    return {
        type: "rich",
        ...rest,
        ...(image === undefined ? {} : { image: object(image, { flags: 0 }) }),
        ...(thumbnail === undefined ? {} : { thumbnail: object(thumbnail, { flags: 0 }) }),
        ...(Array.isArray(fields) ? { fields: fields.map((field) => object(field, { inline: false })) } : {}),
    }
}

function serializeEmbed(raw: unknown): SandboxEmbed | undefined {
    if (typeof raw !== "object" || raw === null) return undefined
    const item = raw as Record<string, unknown>
    const author = typeof item.author === "object" && item.author !== null ? (item.author as Record<string, unknown>) : undefined
    const footer = typeof item.footer === "object" && item.footer !== null ? (item.footer as Record<string, unknown>) : undefined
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
    const map = state.reactionsByMessage.get(messageId)
    if (!map || map.size === 0) return []
    const list: SandboxReaction[] = []
    for (const [emoji, bucket] of map) {
        const count = (bucket.bot ? 1 : 0) + bucket.users.size
        if (count <= 0) continue
        list.push({
            emoji,
            count,
            byBot: bucket.bot,
            byUser: bucket.users.size > 0,
        })
    }
    return list
}

function snapshotAllReactions(state: SandboxBotState): Readonly<Record<string, readonly SandboxReaction[]>> {
    const out: Record<string, readonly SandboxReaction[]> = {}
    for (const messageId of state.reactionsByMessage.keys()) {
        out[messageId] = snapshotMessageReactions(state, messageId)
    }
    return out
}

const botReactionActor = "__bot__"

function mutateReaction(
    state: SandboxBotState,
    messageId: string,
    emoji: string,
    actor: string,
    action: "add" | "remove",
): void {
    let map = state.reactionsByMessage.get(messageId)
    if (!map) {
        if (action === "remove") return
        map = new Map()
        state.reactionsByMessage.set(messageId, map)
    }
    let bucket = map.get(emoji)
    if (!bucket) {
        if (action === "remove") return
        bucket = { bot: false, users: new Set() }
        map.set(emoji, bucket)
    }
    if (actor === botReactionActor) {
        bucket.bot = action === "add"
    } else if (action === "add") {
        bucket.users.add(actor)
    } else {
        bucket.users.delete(actor)
    }
    if (!bucket.bot && bucket.users.size === 0) {
        map.delete(emoji)
    }
}

function serializeReply(message: unknown, fallbackAuthor: string, state?: SandboxBotState): SandboxBotReply {
    const raw = (typeof message === "object" && message !== null ? message : {}) as Record<string, unknown>
    const author = typeof raw.author === "object" && raw.author !== null ? (raw.author as Record<string, unknown>) : undefined
    const embeds = Array.isArray(raw.embeds)
        ? raw.embeds.map(serializeEmbed).filter((embed): embed is SandboxEmbed => embed !== undefined)
        : []
    const id = typeof raw.id === "string" ? raw.id : String(Math.random())
    const channelId = typeof raw.channel_id === "string" ? raw.channel_id : undefined
    const reactions = state ? snapshotMessageReactions(state, id) : []
    return {
        id,
        ...(channelId ? { channelId } : {}),
        author: typeof author?.username === "string" ? author.username : fallbackAuthor,
        content: typeof raw.content === "string" ? raw.content : "",
        embeds,
        ...(reactions.length > 0 ? { reactions } : {}),
    }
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
            ...(typeof entry.providerCode === "string" && entry.providerCode.length > 0 ? { providerCode: entry.providerCode } : {}),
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

function collectTelemetry(
    source: {
        logs(): readonly unknown[]
        requests(): readonly unknown[]
        commands(): readonly unknown[]
        counters(): Record<string, unknown>
        failures(): readonly unknown[]
    },
    state?: SandboxBotState,
): SandboxTelemetry {
    const rawLogs = source.logs()
    const logs: SandboxLogEntry[] = rawLogs.slice(-80).map((item) => {
        const entry = item as Record<string, unknown>
        const error = typeof entry.error === "object" && entry.error !== null ? (entry.error as Record<string, unknown>) : undefined
        const parsedTime = typeof entry.time === "number" ? entry.time : typeof entry.time === "string" ? Date.parse(entry.time) : Number.NaN
        const validationErrors = serializeValidationErrors(error?.validationErrors)
        return {
            time: Number.isFinite(parsedTime) ? parsedTime : Date.now(),
            level: typeof entry.level === "string" ? entry.level : "info",
            category: typeof entry.category === "string" ? entry.category : "sdk",
            code: typeof entry.code === "string" ? entry.code : "",
            message: typeof entry.message === "string" ? entry.message : "",
            ...(typeof entry.hint === "string" && entry.hint.length > 0 ? { hint: entry.hint } : {}),
            ...(typeof entry.requestId === "number" ? { requestId: entry.requestId } : {}),
            ...(typeof entry.route === "string" ? { route: entry.route } : {}),
            ...(typeof entry.status === "number" ? { status: entry.status } : {}),
            ...(typeof entry.delayMs === "number" ? { delayMs: entry.delayMs } : {}),
            ...(typeof entry.durationMs === "number" ? { durationMs: entry.durationMs } : {}),
            ...(typeof entry.event === "string" ? { event: entry.event } : {}),
            ...(typeof entry.command === "string" ? { command: entry.command } : {}),
            ...(typeof error?.name === "string" ? { errorName: error.name } : {}),
            ...(typeof error?.code === "string" ? { errorCode: error.code } : {}),
            ...(typeof error?.message === "string" ? { errorMessage: error.message } : {}),
            ...(typeof error?.hint === "string" ? { errorHint: error.hint } : {}),
            ...(typeof error?.retryable === "boolean" ? { errorRetryable: error.retryable } : {}),
            ...(typeof error?.retryAfterMs === "number" ? { errorRetryAfterMs: error.retryAfterMs } : {}),
            ...(validationErrors ? { errorValidationErrors: validationErrors } : {}),
        }
    })

    // Pair SDK rest.request debug logs with recorded TestRequest entries for accurate status and #requestId
    const restRequestLogs: { readonly method?: string; readonly route?: string; readonly status?: number; readonly requestId?: number; used: boolean }[] = []
    for (const item of rawLogs) {
        const entry = item as Record<string, unknown>
        if (entry.code !== "rest.request") continue
        const fields = typeof entry.fields === "object" && entry.fields !== null ? (entry.fields as Record<string, unknown>) : undefined
        restRequestLogs.push({
            ...(typeof fields?.method === "string" ? { method: fields.method.toUpperCase() } : {}),
            ...(typeof entry.route === "string" ? { route: entry.route } : {}),
            ...(typeof entry.status === "number" ? { status: entry.status } : {}),
            ...(typeof entry.requestId === "number" ? { requestId: entry.requestId } : {}),
            used: false,
        })
    }

    const matchRestLog = (method: string, path: string) => {
        for (const candidate of restRequestLogs) {
            if (candidate.used) continue
            if (candidate.method && candidate.method !== method) continue
            if (candidate.route && !routeMatchesPath(candidate.route, path)) continue
            candidate.used = true
            return candidate
        }
        for (const candidate of restRequestLogs) {
            if (candidate.used) continue
            if (candidate.method && candidate.method !== method) continue
            candidate.used = true
            return candidate
        }
        return undefined
    }

    const allRequests = source.requests()
    const mappedRequests: SandboxRestEntry[] = allRequests.map((item, idx) => {
        const req = item as Record<string, unknown>
        const method = typeof req.method === "string" ? req.method : "GET"
        const path = typeof req.path === "string" ? req.path : "/"
        const matched = req.matched === true
        const bodyObj = typeof req.body === "object" && req.body !== null ? (req.body as Record<string, unknown>) : undefined
        const meta = state?.requestMeta.get(req)
        const logMatch = matchRestLog(method, path)
        const autoMessage = !matched && (isMessageSendPath(method, path) || isMessageEditPath(method, path))
        const status = meta?.status ?? logMatch?.status ?? (autoMessage ? 200 : !matched ? 404 : undefined)
        const responseBody =
            meta?.responseBody ??
            (!matched && !autoMessage
                ? safeJsonPretty({ code: "NOT_FOUND", message: `No test response matches ${method} ${path}` })
                : undefined)
        const body = safeJsonPretty(req.body)
        return {
            index: idx + 1,
            method,
            path,
            matched,
            faultInjected: meta?.faultInjected === true,
            ...(status !== undefined ? { status } : {}),
            ...(logMatch?.requestId !== undefined ? { requestId: logMatch.requestId } : {}),
            bodyPreview: safeJsonPreview(req.body),
            ...(body !== undefined ? { body } : {}),
            ...(responseBody !== undefined ? { responseBody } : {}),
            ...(typeof bodyObj?.content === "string" ? { content: bodyObj.content } : {}),
            hasEmbeds: Array.isArray(bodyObj?.embeds) && bodyObj.embeds.length > 0,
        }
    })
    const requests = mappedRequests.slice(-80)

    const gateway: SandboxGatewayEntry[] = source
        .commands()
        .slice(-60)
        .map((item, index) => {
            const cmd = item as Record<string, unknown>
            const op = typeof cmd.op === "number" ? cmd.op : -1
            const payload = safeJsonPretty(cmd.d)
            return {
                index: index + 1,
                op,
                opName: gatewayOpNames[op] ?? `OP_${op}`,
                shardId: typeof cmd.shardId === "number" ? cmd.shardId : null,
                summary: safeJsonPreview(cmd.d) ?? "null",
                ...(payload !== undefined ? { payload } : {}),
            }
        })

    const rawCounters = source.counters()
    const num = (key: string) => (typeof rawCounters[key] === "number" ? (rawCounters[key] as number) : 0)
    return {
        logs,
        requests,
        gateway,
        counters: {
            restRetries: num("restRetries"),
            rateLimitWaits: num("rateLimitWaits"),
            reconnects: num("reconnects"),
            resumes: num("resumes"),
            commandRejections: num("commandRejections"),
            handlerFailures: num("handlerFailures"),
        },
        failures: source.failures().length,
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
            ...(typeof error.stack === "string" ? { stack: error.stack.split("\n").slice(0, 6).join("\n") } : {}),
        }
    }
    return { name: "Error", message: String(error) }
}

async function disposeActive(): Promise<void> {
    activeFaultRoute?.remove()
    activeFaultRoute = undefined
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
    getCounters: () => { readonly resumes: number; readonly reconnects: number },
    beforeResumes: number,
    beforeReconnects: number,
): Promise<void> {
    const deadline = performance.now() + 4_000
    while (performance.now() < deadline) {
        const current = getCounters()
        if (current.resumes > beforeResumes || current.reconnects > beforeReconnects) return
        await new Promise((resolve) => globalThis.setTimeout(resolve, 40))
    }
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
            pollTimer = globalThis.setTimeout(tick, 20)
        }
        pollTimer = globalThis.setTimeout(tick, 20)
    })

    // Prevent unhandled rejections if the collector pause resolves before a later teardown aborts idle
    void idlePromise.catch(() => {})
    await Promise.race([idlePromise, collectorQuietPromise])
}

function buildPersonas(fixtures: DefaultTestBot["fixtures"]): {
    readonly personas: Record<SandboxPersona, PersonaFixture>
    readonly roles: readonly fluxerlyTesting.WireRole[]
    readonly botMember: fluxerlyTesting.WireMember
    readonly dmChannel: Record<string, unknown>
    readonly guildChannel: fluxerlyTesting.WireChannel
    readonly guildObj: fluxerlyTesting.WireGuild
    readonly appObj: Record<string, unknown>
} {
    const { guild, channel, user, bot } = fixtures.ids
    const P = fluxerly.Permissions
    const basePerms = P.ViewChannel | P.SendMessages | P.ReadMessageHistory | P.AddReactions
    const modPerms = basePerms | P.KickMembers | P.BanMembers | P.ManageMessages | P.ModerateMembers

    const modRoleId = fixtures.nextId()
    const botRoleId = fixtures.nextId()
    const modUserId = fixtures.nextId()
    const memberUserId = fixtures.nextId()
    const dmChannelId = fixtures.nextId()

    const ownerUser = fixtures.user({ id: user, username: "owner", global_name: "Owner" })
    const modUser = fixtures.user({ id: modUserId, username: "moderator", global_name: "Moderator" })
    const memberUser = fixtures.user({ id: memberUserId, username: "member", global_name: "Member" })
    const botUser = fixtures.botUser()

    const ownerMember = fixtures.member({ user: ownerUser, roles: [] })
    const modMember = fixtures.member({ user: modUser, roles: [modRoleId] })
    const memberMember = fixtures.member({ user: memberUser, roles: [] })
    const botMember = fixtures.member({ user: botUser, roles: [botRoleId] })

    const everyoneRole = fixtures.role({ id: guild, name: "@everyone", position: 0, permissions: basePerms.toString() })
    const modRole = fixtures.role({ id: modRoleId, name: "Moderator", position: 2, permissions: modPerms.toString() })
    const botRole = fixtures.role({ id: botRoleId, name: "Bot", position: 3, permissions: P.Administrator.toString() })

    const guildObj = fixtures.guild({ owner_id: ownerUser.id })
    const guildChannel = fixtures.channel({ id: channel, guild_id: guild })
    const dmChannel = {
        id: dmChannelId,
        type: 1,
        recipients: [ownerUser],
        name: null,
        icon: null,
        owner_id: null,
        last_message_id: null,
    }
    const appObj = {
        id: bot,
        name: "fluxerly-bot",
        icon: null,
        description: "Offline Fluxerly.js sandbox bot",
        bot_public: true,
        bot_require_code_grant: false,
        owner: ownerUser,
    }

    return {
        personas: {
            owner: { user: ownerUser, member: ownerMember, channelId: channel, guildId: guild },
            moderator: { user: modUser, member: modMember, channelId: channel, guildId: guild },
            member: { user: memberUser, member: memberMember, channelId: channel, guildId: guild },
            dm: { user: ownerUser, channelId: dmChannelId },
        },
        roles: [everyoneRole, modRole, botRole],
        botMember,
        dmChannel,
        guildChannel,
        guildObj,
        appObj,
    }
}

function installDefaultSandboxFixtures(
    target: {
        readonly fixtures: DefaultTestBot["fixtures"]
        readonly rest: DefaultTestBot["rest"]
    },
    options: { readonly installEchoResponders?: boolean } = {},
): SandboxBotState {
    const requestMeta = new WeakMap<object, RequestMeta>()
    const sentMessagesById = new Map<string, EchoedWireMessage>()
    const reactionsByMessage = new Map<string, Map<string, ReactionBucket>>()
    const { guild, channel, bot } = target.fixtures.ids
    const built = buildPersonas(target.fixtures)
    const { personas, roles, botMember, dmChannel, guildChannel, guildObj, appObj } = built

    const state: SandboxBotState = {
        requestMeta,
        sentMessagesById,
        reactionsByMessage,
        personas,
        usesEchoResponders: options.installEchoResponders === true,
    }

    const respondFixture = (matcher: string, body: unknown, status = 200) => {
        const pretty = body === undefined ? undefined : safeJsonPretty(body)
        target.rest.respond(matcher, (request) => {
            requestMeta.set(request, { status, faultInjected: false, ...(pretty !== undefined ? { responseBody: pretty } : {}) })
            return body === undefined ? { status } : { status, body }
        })
    }

    respondFixture(`GET /guilds/${guild}`, guildObj)
    respondFixture(`GET /guilds/${guild}/members/${personas.owner.user.id}`, personas.owner.member)
    respondFixture(`GET /guilds/${guild}/members/${personas.moderator.user.id}`, personas.moderator.member)
    respondFixture(`GET /guilds/${guild}/members/${personas.member.user.id}`, personas.member.member)
    respondFixture(`GET /guilds/${guild}/members/${bot}`, botMember)
    respondFixture(`GET /guilds/${guild}/roles`, roles)
    respondFixture(`GET /channels/${channel}`, guildChannel)
    respondFixture(`GET /channels/${personas.dm.channelId}`, dmChannel)
    respondFixture(`GET /users/${personas.owner.user.id}`, personas.owner.user)
    respondFixture(`GET /users/${personas.moderator.user.id}`, personas.moderator.user)
    respondFixture(`GET /users/${personas.member.user.id}`, personas.member.user)
    respondFixture("GET /users/@me", target.fixtures.botUser())
    respondFixture("GET /oauth2/applications/@me", appObj)

    // Default 204 reaction and message-delete responders installed before user/fault routes so overrides still win
    target.rest.respond("PUT /channels/:channelId/messages/:messageId/reactions/:emoji/@me", (request) => {
        const [, , , , messageId, , rawEmoji] = request.path.split("/")
        if (messageId && rawEmoji) mutateReaction(state, messageId, decodeEmojiSegment(rawEmoji), botReactionActor, "add")
        requestMeta.set(request, { status: 204, faultInjected: false })
        return { status: 204 }
    })
    target.rest.respond("DELETE /channels/:channelId/messages/:messageId/reactions/:emoji/@me", (request) => {
        const [, , , , messageId, , rawEmoji] = request.path.split("/")
        if (messageId && rawEmoji) mutateReaction(state, messageId, decodeEmojiSegment(rawEmoji), botReactionActor, "remove")
        requestMeta.set(request, { status: 204, faultInjected: false })
        return { status: 204 }
    })
    target.rest.respond("DELETE /channels/:channelId/messages/:messageId/reactions/:emoji/:userId", (request) => {
        const [, , , , messageId, , rawEmoji, userId] = request.path.split("/")
        if (messageId && rawEmoji && userId) {
            mutateReaction(state, messageId, decodeEmojiSegment(rawEmoji), userId === "@me" || userId === bot ? botReactionActor : userId, "remove")
        }
        requestMeta.set(request, { status: 204, faultInjected: false })
        return { status: 204 }
    })
    target.rest.respond("DELETE /channels/:channelId/messages/:messageId/reactions/:emoji", (request) => {
        const [, , , , messageId, , rawEmoji] = request.path.split("/")
        if (messageId && rawEmoji) state.reactionsByMessage.get(messageId)?.delete(decodeEmojiSegment(rawEmoji))
        requestMeta.set(request, { status: 204, faultInjected: false })
        return { status: 204 }
    })
    target.rest.respond("DELETE /channels/:channelId/messages/:messageId/reactions", (request) => {
        const [, , , , messageId] = request.path.split("/")
        if (messageId) state.reactionsByMessage.delete(messageId)
        requestMeta.set(request, { status: 204, faultInjected: false })
        return { status: 204 }
    })
    target.rest.respond("DELETE /channels/:channelId/messages/:messageId", (request) => {
        const [, , , , messageId] = request.path.split("/")
        if (messageId) state.sentMessagesById.delete(messageId)
        requestMeta.set(request, { status: 204, faultInjected: false, ...(messageId ? { deletedId: messageId } : {}) })
        return { status: 204 }
    })

    if (options.installEchoResponders) {
        const botAuthor = target.fixtures.botUser()
        target.rest.respond("POST /channels/:channelId/messages", (request) => {
            const [, , channelId] = request.path.split("/")
            const body = typeof request.body === "object" && request.body !== null ? (request.body as Record<string, unknown>) : {}
            const { guild_id: _, ...message } = target.fixtures.message({
                id: target.fixtures.nextId(),
                channel_id: channelId!,
                author: botAuthor,
                content: typeof body.content === "string" ? normalizeMessageText(body.content) : "",
                embeds: Array.isArray(body.embeds) ? body.embeds.map(echoedEmbed) : [],
                flags: typeof body.flags === "number" ? body.flags : 0,
                tts: body.tts === true,
                edited_timestamp: null,
            })
            const id = String(message.id)
            sentMessagesById.set(id, message)
            const responseBody = safeJsonPretty(message)
            requestMeta.set(request, { status: 200, faultInjected: false, responseBody, sentMessage: message })
            return { status: 200, body: message }
        })

        target.rest.respond("PATCH /channels/:channelId/messages/:messageId", (request) => {
            const [, , channelId, , messageId] = request.path.split("/")
            const body = typeof request.body === "object" && request.body !== null ? (request.body as Record<string, unknown>) : {}
            const previous = messageId ? sentMessagesById.get(messageId) : undefined
            const nextContent =
                typeof body.content === "string"
                    ? normalizeMessageText(body.content)
                    : typeof previous?.content === "string"
                      ? previous.content
                      : ""
            const nextEmbeds = Array.isArray(body.embeds)
                ? body.embeds.map(echoedEmbed)
                : Array.isArray(previous?.embeds)
                  ? previous.embeds
                  : []
            const { guild_id: _, ...message } = target.fixtures.message({
                id: messageId!,
                channel_id: channelId!,
                author: botAuthor,
                content: nextContent,
                embeds: nextEmbeds,
                flags: typeof body.flags === "number" ? body.flags : 0,
                tts: body.tts === true,
                edited_timestamp: new Date().toISOString(),
            })
            if (messageId) sentMessagesById.set(messageId, message)
            const responseBody = safeJsonPretty(message)
            requestMeta.set(request, { status: 200, faultInjected: false, responseBody, editedMessage: message })
            return { status: 200, body: message }
        })
    }

    return state
}

function collectTurnDelta(
    slice: readonly unknown[],
    botName: string,
    state: SandboxBotState,
    fallbackReplies?: readonly SandboxBotReply[],
): BotTurnDelta {
    const replies: SandboxBotReply[] = []
    const edits: SandboxMessageEdit[] = []
    const deletedIds: string[] = []

    for (const item of slice) {
        const req = item as Record<string, unknown>
        const meta = state.requestMeta.get(req)
        if (meta?.sentMessage) {
            replies.push(serializeReply(meta.sentMessage, botName, state))
        }
        if (meta?.editedMessage) {
            const edited = meta.editedMessage
            const embeds = Array.isArray(edited.embeds)
                ? edited.embeds.map(serializeEmbed).filter((embed): embed is SandboxEmbed => embed !== undefined)
                : []
            edits.push({
                id: String(edited.id),
                ...(typeof edited.channel_id === "string" ? { channelId: edited.channel_id } : {}),
                content: typeof edited.content === "string" ? edited.content : "",
                embeds,
            })
        } else if (!state.usesEchoResponders && typeof req.method === "string" && typeof req.path === "string" && isMessageEditPath(req.method, req.path)) {
            const [, , channelId, , messageId] = req.path.split("/")
            const body = typeof req.body === "object" && req.body !== null ? (req.body as Record<string, unknown>) : {}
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
        if (meta?.deletedId) {
            deletedIds.push(meta.deletedId)
        }
    }

    const finalReplies = replies.length > 0 || state.usesEchoResponders ? replies : (fallbackReplies ?? [])
    return {
        replies: finalReplies,
        edits,
        deletedIds,
        reactions: snapshotAllReactions(state),
    }
}

function buildPersonaMessageOverrides(state: SandboxBotState, persona: SandboxPersona): Record<string, unknown> {
    const target = state.personas[persona] ?? state.personas.owner
    return {
        author: target.user,
        channel_id: target.channelId,
        guild_id: target.guildId,
    }
}

function buildReactionEmojiWire(emoji: string): { readonly name: string; readonly id?: string } {
    const customMatch = /^([A-Za-z0-9_-]{1,32}):(\d+)$/.exec(emoji)
    if (customMatch) return { name: customMatch[1]!, id: customMatch[2]! }
    return { name: emoji }
}

function snapshotBotDiagnostics(bot: {
    readonly client: {
        diagnostics(): {
            readonly rest: { readonly activeRequests: number; readonly queuedRequests: number; readonly rateLimitHold: unknown }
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

function wrapDefaultTestBot(bot: DefaultTestBot, existingState?: SandboxBotState): ActiveBotHandle {
    const state = existingState ?? installDefaultSandboxFixtures(bot, { installEchoResponders: false })
    const botName = bot.fixtures.botUser().username ?? "fluxerly-bot"
    const countSends = () => bot.requests().filter((req) => req.method === "POST" && /^\/channels\/[^/]+\/messages$/.test(req.path)).length

    return {
        kind: "default",
        botName,
        canSay: typeof bot.say === "function",
        rest: bot.rest,
        state,
        totalSendCount: countSends,
        async say(content: string, persona: SandboxPersona) {
            const beforeReqs = bot.requests().length
            const overrides = buildPersonaMessageOverrides(state, persona)
            if (state.usesEchoResponders) {
                const wireMsg = bot.fixtures.message({ ...overrides, content: normalizeMessageText(content) })
                bot.emit("MESSAGE_CREATE", wireMsg)
                await waitForBotSettle(
                    () => bot.idle({ timeoutMs: 8_000 }),
                    () => snapshotBotDiagnostics(bot),
                )
                return collectTurnDelta(bot.requests().slice(beforeReqs), botName, state)
            }
            const beforeSendCount = countSends()
            const rawReplies = await bot.say(content, { message: overrides, timeoutMs: 8_000 })
            const fallbackReplies = rawReplies
                .filter((_message, offset) => !rejectedSendIndexes.has(beforeSendCount + offset))
                .map((message) => serializeReply(message, botName, state))
            return collectTurnDelta(bot.requests().slice(beforeReqs), botName, state, fallbackReplies)
        },
        async react(messageId: string, channelId: string | undefined, emoji: string, action: "add" | "remove", persona: SandboxPersona) {
            const beforeReqs = bot.requests().length
            const target = state.personas[persona] ?? state.personas.owner
            const resolvedChannelId = channelId ?? target.channelId
            const inDm = resolvedChannelId === state.personas.dm.channelId || target.guildId === undefined
            mutateReaction(state, messageId, emoji, target.user.id, action)
            const eventType = action === "add" ? "MESSAGE_REACTION_ADD" : "MESSAGE_REACTION_REMOVE"
            bot.emit(eventType, {
                user_id: target.user.id,
                channel_id: resolvedChannelId,
                message_id: messageId,
                emoji: buildReactionEmojiWire(emoji),
                ...(!inDm && target.guildId ? { guild_id: target.guildId, ...(target.member ? { member: target.member } : {}) } : {}),
            })
            await waitForBotSettle(
                () => bot.idle({ timeoutMs: 8_000 }),
                () => snapshotBotDiagnostics(bot),
            )
            return collectTurnDelta(bot.requests().slice(beforeReqs), botName, state)
        },
        async disconnect() {
            const before = bot.counters()
            bot.disconnect({ code: 4000 })
            await waitForGatewayRecovery(() => bot.counters(), before.resumes, before.reconnects)
            await bot.idle({ timeoutMs: 5_000 })
        },
        telemetry() {
            return collectTelemetry(
                {
                    logs: () => bot.logs(),
                    requests: () => bot.requests(),
                    commands: () => bot.commands(),
                    counters: () => bot.counters() as unknown as Record<string, unknown>,
                    failures: () => bot.failures(),
                },
                state,
            )
        },
        async dispose() {
            // Read failures so UnhandledTestFailuresError does not disrupt sandbox teardown
            bot.failures()
            await bot.shutdown()
        },
    }
}

async function bootEffectBot(options: Record<string, unknown>): Promise<ActiveBotHandle> {
    const scope = Scope.makeUnsafe()
    const mergedOptions = {
        ...options,
        logging: {
            level: "debug",
            ...(typeof options.logging === "object" && options.logging !== null ? (options.logging as Record<string, unknown>) : {}),
        },
    }
    try {
        const bot = await Effect.runPromise(
            fluxerlyEffectTesting.createTestBot(mergedOptions as never).pipe(Scope.provide(scope)) as unknown as Effect.Effect<
                {
                    readonly client: {
                        diagnostics(): {
                            readonly rest: { readonly activeRequests: number; readonly queuedRequests: number; readonly rateLimitHold: unknown }
                            readonly gatewayRequests: { readonly activeRequests: number }
                            readonly events: { readonly reactionCollectors: number; readonly messageCollectors: number }
                        }
                    }
                    readonly fixtures: DefaultTestBot["fixtures"]
                    readonly rest: DefaultTestBot["rest"]
                    ready(): Effect.Effect<void, unknown>
                    emit(type: string, payload: unknown): Effect.Effect<void, unknown>
                    say(content: string, options?: { timeoutMs?: number; message?: Record<string, unknown> }): Effect.Effect<readonly unknown[], unknown>
                    disconnect(options?: { code?: number }): Effect.Effect<void, unknown>
                    idle(options?: { timeoutMs?: number }): Effect.Effect<void, unknown>
                    logs(): readonly unknown[]
                    requests(): readonly { readonly method: string; readonly path: string }[]
                    commands(): readonly unknown[]
                    counters(): { readonly resumes: number; readonly reconnects: number } & Record<string, unknown>
                    failures(): readonly unknown[]
                },
                unknown
            >,
        )
        const state = installDefaultSandboxFixtures(bot, { installEchoResponders: true })
        await Effect.runPromise(bot.ready())
        const botName = bot.fixtures.botUser().username ?? "fluxerly-bot"
        const countSends = () =>
            bot.requests().filter((req: { readonly method: string; readonly path: string }) => req.method === "POST" && /^\/channels\/[^/]+\/messages$/.test(req.path))
                .length
        return {
            kind: "effect",
            botName,
            canSay: true,
            rest: bot.rest,
            state,
            totalSendCount: countSends,
            async say(content: string, persona: SandboxPersona) {
                const beforeReqs = bot.requests().length
                const overrides = buildPersonaMessageOverrides(state, persona)
                const wireMsg = bot.fixtures.message({ ...overrides, content: normalizeMessageText(content) })
                await Effect.runPromise(bot.emit("MESSAGE_CREATE", wireMsg))
                await waitForBotSettle(
                    () => Effect.runPromise(bot.idle({ timeoutMs: 8_000 })),
                    () => snapshotBotDiagnostics(bot),
                )
                return collectTurnDelta(bot.requests().slice(beforeReqs), botName, state)
            },
            async react(messageId: string, channelId: string | undefined, emoji: string, action: "add" | "remove", persona: SandboxPersona) {
                const beforeReqs = bot.requests().length
                const target = state.personas[persona] ?? state.personas.owner
                const resolvedChannelId = channelId ?? target.channelId
                const inDm = resolvedChannelId === state.personas.dm.channelId || target.guildId === undefined
                mutateReaction(state, messageId, emoji, target.user.id, action)
                const eventType = action === "add" ? "MESSAGE_REACTION_ADD" : "MESSAGE_REACTION_REMOVE"
                await Effect.runPromise(
                    bot.emit(eventType, {
                        user_id: target.user.id,
                        channel_id: resolvedChannelId,
                        message_id: messageId,
                        emoji: buildReactionEmojiWire(emoji),
                        ...(!inDm && target.guildId ? { guild_id: target.guildId, ...(target.member ? { member: target.member } : {}) } : {}),
                    }),
                )
                await waitForBotSettle(
                    () => Effect.runPromise(bot.idle({ timeoutMs: 8_000 })),
                    () => snapshotBotDiagnostics(bot),
                )
                return collectTurnDelta(bot.requests().slice(beforeReqs), botName, state)
            },
            async disconnect() {
                const before = bot.counters()
                await Effect.runPromise(bot.disconnect({ code: 4000 }))
                await waitForGatewayRecovery(() => bot.counters(), before.resumes, before.reconnects)
                await Effect.runPromise(bot.idle({ timeoutMs: 5_000 }))
            },
            telemetry() {
                return collectTelemetry(
                    {
                        logs: () => bot.logs(),
                        requests: () => bot.requests(),
                        commands: () => bot.commands(),
                        counters: () => bot.counters(),
                        failures: () => bot.failures(),
                    },
                    state,
                )
            },
            async dispose() {
                bot.failures()
                await Effect.runPromise(Scope.close(scope, Exit.void))
            },
        }
    } catch (error) {
        await Effect.runPromise(Scope.close(scope, Exit.void)).catch(() => {})
        throw error
    }
}

function isTestClientLike(value: unknown): value is DefaultTestBot | DefaultTestClient {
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
        if (key === "token" || key === "signal" || key === "processSignals" || key === "reportFailure" || key === "drainMs") continue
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
    runStartMs = performance.now()
    let compileMs = 0

    // Replace import.meta.main so starter snippets pasted from docs never try to open a real network socket
    const prepared = code.replaceAll("import.meta.main", "false")

    let compiled: string
    const compileStart = performance.now()
    try {
        compiled = transform(prepared, {
            transforms: ["typescript", "imports"],
            disableESTransforms: true,
        }).code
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

    const sandboxFluxerly = Object.freeze({
        ...fluxerly,
        runBot: ((options: Record<string, unknown>) => {
            capturedRunBotOptions = sanitizeRunBotOptions(options)
            return Promise.resolve({
                isOk: () => true,
                isErr: () => false,
                value: undefined,
            })
        }) as unknown as typeof fluxerly.runBot,
    })

    const sandboxFluxerlyEffect = Object.freeze({
        ...fluxerlyEffect,
        runBot: ((options: Record<string, unknown>) => {
            capturedEffectRunBotOptions = sanitizeRunBotOptions(options)
            return Effect.void
        }) as unknown as typeof fluxerlyEffect.runBot,
    })

    const sandboxTesting = Object.freeze({
        ...fluxerlyTesting,
        createTestBot: ((options: Parameters<typeof fluxerlyTesting.createTestBot>[0]) => {
            const bot = fluxerlyTesting.createTestBot({
                ...options,
                logging: {
                    level: "debug",
                    ...options?.logging,
                },
            })
            trackedStates.set(bot, installDefaultSandboxFixtures(bot, { installEchoResponders: false }))
            trackedBots.push(bot)
            return bot
        }) as typeof fluxerlyTesting.createTestBot,
    })

    const nodeTestRunner = createNodeTestRunner((level, text) => emitConsole(level, [text], runId))

    const moduleMap = new Map<string, unknown>([
        ["@neontechspace/fluxerly", sandboxFluxerly],
        ["@neontechspace/fluxerly/testing", sandboxTesting],
        ["@neontechspace/fluxerly/effect", sandboxFluxerlyEffect],
        ["@neontechspace/fluxerly/effect/testing", fluxerlyEffectTesting],
        ["effect", effectNamespace],
        ["effect/Effect", Effect],
        ["effect/Cause", Cause],
        ["effect/Context", Context],
        ["effect/Duration", Duration],
        ["effect/Exit", Exit],
        ["effect/Layer", Layer],
        ["effect/Schedule", Schedule],
        ["effect/Scope", Scope],
        ["node:timers/promises", nodeTimersPromises],
        ["node:assert/strict", nodeAssertStrictModule],
        ["node:assert", nodeAssertStrictModule],
        ["node:test", nodeTestRunner.module],
    ])

    const sandboxRequire = (specifier: string): unknown => {
        if (specifier === "@neontechspace/fluxerly/effect" || specifier === "@neontechspace/fluxerly/effect/testing" || specifier === "effect" || specifier.startsWith("effect/")) {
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
            nextHandle = wrapDefaultTestBot(candidate as DefaultTestBot, trackedStates.get(candidate))
        } else if (isBotConfigLike(candidate)) {
            const hasEffectSourceImport = /\b(?:from\s*|import\s*\()["'](?:effect(?:\/[^"']*)?|@neontechspace\/fluxerly\/effect(?:\/[^"']*)?)["']/.test(prepared)
            const hasDefaultSourceImport = /\b(?:from\s*|import\s*\()["']@neontechspace\/fluxerly(?:\/testing)?["']/.test(prepared)
            const shouldBootEffect = usedEffectImport || (!usedDefaultImport && (hasEffectSourceImport ? true : hasDefaultSourceImport ? false : mode === "effect"))
            if (shouldBootEffect) {
                nextHandle = await bootEffectBot(candidate)
            } else {
                const bot = fluxerlyTesting.createTestBot({
                    ...candidate,
                    logging: {
                        level: "debug",
                        ...(typeof candidate.logging === "object" && candidate.logging !== null
                            ? (candidate.logging as Record<string, unknown>)
                            : {}),
                    },
                } as Parameters<typeof fluxerlyTesting.createTestBot>[0])
                const botState = installDefaultSandboxFixtures(bot, { installEchoResponders: true })
                trackedBots.push(bot)
                await bot.ready()
                nextHandle = wrapDefaultTestBot(bot, botState)
            }
        } else if (capturedEffectRunBotOptions !== undefined) {
            nextHandle = await bootEffectBot(capturedEffectRunBotOptions)
        } else if (capturedRunBotOptions !== undefined) {
            const bot = fluxerlyTesting.createTestBot({
                ...capturedRunBotOptions,
                logging: {
                    level: "debug",
                    ...(typeof capturedRunBotOptions.logging === "object" && capturedRunBotOptions.logging !== null
                        ? (capturedRunBotOptions.logging as Record<string, unknown>)
                        : {}),
                },
            } as Parameters<typeof fluxerlyTesting.createTestBot>[0])
            const botState = installDefaultSandboxFixtures(bot, { installEchoResponders: true })
            trackedBots.push(bot)
            await bot.ready()
            nextHandle = wrapDefaultTestBot(bot, botState)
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
        const runMs = Math.round((performance.now() - execStart) * 10) / 10
        post({
            type: "runResult",
            runId,
            ok: true,
            compileMs,
            runMs,
            interactive: Boolean(activeHandle?.canSay),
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

async function handleSay(requestId: number, content: string, persona: SandboxPersona = "owner"): Promise<void> {
    const handle = activeHandle
    if (!handle) {
        post({
            type: "sayResult",
            requestId,
            ok: false,
            durationMs: 0,
            replies: [],
            telemetry: emptyTelemetry(),
            error: { name: "SandboxError", message: "No active bot is running. Export a defineBot config or click Run first" },
        })
        return
    }
    const start = performance.now()
    try {
        const delta = await handle.say(content, persona)
        if (activeHandle !== handle) return
        const durationMs = Math.round((performance.now() - start) * 10) / 10
        post({
            type: "sayResult",
            requestId,
            ok: true,
            durationMs,
            replies: delta.replies,
            edits: delta.edits,
            deletedIds: delta.deletedIds,
            reactions: delta.reactions,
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
            telemetry: handle.telemetry(),
            error: serializeError(error),
        })
    }
}

async function handleReact(
    requestId: number,
    messageId: string,
    channelId: string | undefined,
    emoji: string,
    action: "add" | "remove",
    persona: SandboxPersona = "owner",
): Promise<void> {
    const handle = activeHandle
    if (!handle) {
        post({
            type: "reactResult",
            requestId,
            ok: false,
            durationMs: 0,
            replies: [],
            edits: [],
            deletedIds: [],
            reactions: {},
            telemetry: emptyTelemetry(),
            error: { name: "SandboxError", message: "No active bot is running" },
        })
        return
    }
    const start = performance.now()
    try {
        const delta = await handle.react(messageId, channelId, emoji, action, persona)
        if (activeHandle !== handle) return
        const durationMs = Math.round((performance.now() - start) * 10) / 10
        post({
            type: "reactResult",
            requestId,
            ok: true,
            durationMs,
            replies: delta.replies,
            edits: delta.edits,
            deletedIds: delta.deletedIds,
            reactions: delta.reactions,
            telemetry: handle.telemetry(),
        })
    } catch (error) {
        if (activeHandle !== handle) return
        const durationMs = Math.round((performance.now() - start) * 10) / 10
        post({
            type: "reactResult",
            requestId,
            ok: false,
            durationMs,
            replies: [],
            edits: [],
            deletedIds: [],
            reactions: snapshotAllReactions(handle.state),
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
                note: "Dropped shard 0 with close code 4000. Fluxerly resumed the session cleanly",
                telemetry: handle.telemetry(),
            })
            return
        }

        activeFaultRoute?.remove()
        const route = handle.rest.respond("POST /channels/:id/messages", (request) => {
            route.remove()
            if (activeFaultRoute === route) activeFaultRoute = undefined
            // Use the unsliced REST count so rejected indexes stay aligned with say() after 80+ requests
            const sendCount = handle.totalSendCount()
            if (sendCount > 0) rejectedSendIndexes.add(sendCount - 1)
            if (fault === "429") {
                const body = { code: "RATE_LIMITED", message: "You are being rate limited", retry_after: 0.35 }
                handle.state.requestMeta.set(request, { status: 429, faultInjected: true, responseBody: safeJsonPretty(body) })
                return {
                    status: 429,
                    headers: { "retry-after": "0.35" },
                    body,
                }
            }
            if (fault === "403") {
                const body = { code: "MISSING_PERMISSIONS", message: "Missing Permissions" }
                handle.state.requestMeta.set(request, { status: 403, faultInjected: true, responseBody: safeJsonPretty(body) })
                return {
                    status: 403,
                    body,
                }
            }
            const body = { code: "UNKNOWN_CHANNEL", message: "Unknown Channel" }
            handle.state.requestMeta.set(request, { status: 404, faultInjected: true, responseBody: safeJsonPretty(body) })
            return {
                status: 404,
                body,
            }
        })
        activeFaultRoute = route

        const note =
            fault === "429"
                ? "Armed next reply with HTTP 429 (Retry-After: 0.35s). Send a command to watch automatic rate-limit recovery"
                : fault === "403"
                  ? "Armed next reply with HTTP 403 Missing Permissions. Send a command to inspect the typed Result error"
                  : "Armed next reply with HTTP 404 Unknown Channel. Send a command to inspect the typed Result error"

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
    activeFaultRoute?.remove()
    activeFaultRoute = undefined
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
    } else if (data.type === "say") {
        void handleSay(data.requestId, data.content, data.persona ?? "owner")
    } else if (data.type === "react") {
        void handleReact(data.requestId, data.messageId, data.channelId, data.emoji, data.action, data.persona ?? "owner")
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
    bootMs: Math.round((performance.now() - bootStart) * 10) / 10,
    sdkVersion: sdkMeta.version,
})
