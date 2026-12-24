/**
 * Test client harness shared by the default and native testing entry points: Option handling, log capture and the
 * in-memory transport pair.
 * Invariant: A test client reaches no network. Its options always route HTTP and WebSocket traffic through the fake
 * transport, its log records reach logs() and any caller sinks at the caller's level, its unhandled failures reach
 * failures() and the shutdown check at any level, and closing the harness closes every fake socket and refuses later
 * requests. This module has no Effect imports, so default declarations stay free of Effect.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
// Real timers even when a test fakes the global ones, so idle can count quiet event loop turns
import { clearImmediate, clearTimeout, setImmediate, setTimeout } from "node:timers"
import { ClientClosedError, ConfigurationError } from "#sdk/errors"
import type { LogCategory, LogLevel, LogRecord, LoggingOptions, LogSink } from "#sdk/logging"
import type { TransportOptions } from "#sdk/rest"
import type { ClientDiagnostics } from "#sdk/client"
import type { LogCode } from "../code-catalogue.js"
import { clientServices } from "../client-registry.js"
import { clientOptionKeys } from "../configuration.js"
import { Opcode } from "../protocol/gateway.js"
import { guildShardId } from "../sharding.js"
import { normalizeText } from "../text-normalize.js"
import { errorInfo, isThenable } from "../logging.js"
import { maskText } from "../masking.js"
import { unsupportedKeyHint } from "../suggest.js"
import { createFixtures, fixtureToken, type Fixtures, type WireMember, type WireMessage } from "./fixtures.js"
import { TestGatewayTransport } from "./gateway.js"
import { TestHttp, type TestRecordInput } from "./http.js"
import { TestTimeoutError, UnhandledTestFailuresError } from "./errors.js"
import type {
    TestEmitOptions,
    TestReactionTarget,
    TestReactOptions,
    TestReplayEvent,
    TestReplayOptions,
    TestRequest,
    TestSayOptions,
    TestSettings,
    TestTurnBan,
    TestTurnChannelEdit,
    TestTurnDeletion,
    TestTurnKick,
    TestTurnReaction,
    TestTurnResult,
    TestTurnRoleChange,
    TestWaitOptions,
    TestWorld,
    TestWorldOptions,
} from "./types.js"
import { timedWait, waitTimeout } from "./wait.js"
import { parseTestReactionEmoji } from "./world-messages.js"
import {
    attachWorldClock,
    createTestWorld,
    describePersonaMessage,
    isTestWorld,
    observeDeliveredEvent,
    testWorldOptionKeys,
} from "./world.js"

const defaultHeartbeatIntervalMs = 41_250
/** Consecutive quiet event loop turns after which idle treats the client as settled */
const idleTurns = 3
/**
 * Consecutive quiet event loop turns after which advance treats work that is still running as waiting for the manual
 * clock, such as a request in a rate limit wait or a handler awaiting waitFor, so the clock can move on. They count
 * only while every running handler and task run awaits an SDK call, so the turns measure SDK work in memory, never the
 * application's own I/O or timers
 */
const blockedTurns = 10

/**
 * The work in progress that idle waits for: The client's diagnostics, its scheduled task runs in progress and its
 * handler invocations, including received events still waiting for a handler that has not started. Handler
 * invocations and task runs whose code is not awaiting an SDK call are counted apart, because only the application can
 * end that wait
 */
export interface TestClientWork {
    readonly diagnostics: ClientDiagnostics
    readonly runningTasks: number
    readonly pendingHandlers: number
    readonly pendingGatewayFrames: number
    readonly callbacksOutsideSdk: number
}

/** The client's work in progress that idle and say wait for, including scheduled task runs and queued handler events */
export function clientWork(client: { diagnostics(): TestClientWork["diagnostics"] }): () => TestClientWork {
    return () => {
        const services = clientServices(client)
        const handlers = services?.events.drainState()
        return {
            diagnostics: client.diagnostics(),
            runningTasks: services?.tasks.running ?? 0,
            pendingHandlers: handlers === undefined ? 0 : handlers.running + handlers.waiting,
            pendingGatewayFrames: services?.pendingGatewayFrames() ?? 0,
            callbacksOutsideSdk:
                (services?.events.callbackRuns.outsideSdk ?? 0) + (services?.tasks.callbackRuns.outsideSdk ?? 0),
        }
    }
}

/**
 * Codes the failure reporter logs at Error for a handler, command, callback, scheduled task or onError hook failure, or
 * a subscription stopped by overflow. The reported value can be any error, such as the Fluxer rejection of a failed
 * reply a handler returned, so these records count whatever the error's origin
 */
const reportedFailureCodes: ReadonlySet<LogCode> = new Set<LogCode>([
    "events.handlerFailed",
    "events.hookFailed",
    "events.overflow",
    "commands.failed",
    "collectors.callbackFailed",
    "collectors.filterFailed",
    "cleanup.progressFailed",
    "cache.policyFailed",
    "lifecycle.observerFailed",
    "lifecycle.taskFailed",
])

/**
 * Whether a record reports a failure no application code handled: A failure the reporter logged at Error because no
 * onError hook took it, or another application callback failure logged at Error or Fatal
 */
function unhandledFailure(record: LogRecord): boolean {
    if (record.level !== "error" && record.level !== "fatal") return false
    if (reportedFailureCodes.has(record.code as LogCode)) return true
    return record.error?.origin === "application"
}

/** The parts of a client's logger that the harness uses */
interface TestLogger {
    errorTap: ((record: LogRecord) => void) | undefined
    readonly secrets: readonly string[]
    enabled(level: LogLevel, category: LogCategory): boolean
    outputFailure(error: unknown): void
}

/** Test settings that test clients accept besides the client options */
const testSettingKeys = ["user", "heartbeatIntervalMs", "world"]

const decimalIdPattern = /^(0|[1-9][0-9]*)$/

function isDecimalId(value: unknown): value is string {
    return typeof value === "string" && decimalIdPattern.test(value)
}

function resolveTestWorld(raw: unknown, botUserOverride: TestSettings["user"]): TestWorld | undefined {
    if (raw === undefined || raw === false) return undefined
    if (raw === true) return createTestWorld(botUserOverride === undefined ? {} : { botUser: botUserOverride })
    if (isTestWorld(raw)) return raw
    if (typeof raw !== "object" || raw === null || Array.isArray(raw))
        throw new ConfigurationError(
            "configuration",
            "Test world must be a boolean, a TestWorld or a TestWorldOptions object",
        )
    const unsupported = Object.keys(raw).find((key) => !testWorldOptionKeys.includes(key))
    if (unsupported !== undefined)
        throw new ConfigurationError("configuration", `Unsupported test world option ${JSON.stringify(unsupported)}`, {
            hint: unsupportedKeyHint(unsupported, testWorldOptionKeys),
        })
    const options = raw as TestWorldOptions
    try {
        return createTestWorld({
            ...options,
            ...(botUserOverride !== undefined && options.botUser === undefined ? { botUser: botUserOverride } : {}),
        })
    } catch (cause) {
        if (cause instanceof TypeError) throw new ConfigurationError("configuration", cause.message, { cause })
        throw cause
    }
}

function parseReactionTarget(target: unknown): {
    readonly messageId: string
    readonly channelId?: string | undefined
    readonly guildId?: string | undefined
} {
    if (typeof target === "string") {
        if (!isDecimalId(target))
            throw new ConfigurationError(
                "configuration",
                "Test reaction target message ID must be a decimal snowflake string",
            )
        return { messageId: target }
    }
    if (typeof target !== "object" || target === null || Array.isArray(target))
        throw new ConfigurationError(
            "configuration",
            "Test reaction target must be a message ID string or a message object",
        )
    const record = target as Record<string, unknown>
    if (!isDecimalId(record.id))
        throw new ConfigurationError("configuration", "Test reaction target.id must be a decimal snowflake string")
    const channelId = record.channelId !== undefined ? record.channelId : record.channel_id
    if (channelId !== undefined && !isDecimalId(channelId))
        throw new ConfigurationError(
            "configuration",
            "Test reaction target channel ID must be a decimal snowflake string",
        )
    const guildId = record.guildId !== undefined ? record.guildId : record.guild_id
    if (guildId !== undefined && !isDecimalId(guildId))
        throw new ConfigurationError(
            "configuration",
            "Test reaction target guild ID must be a decimal snowflake string",
        )
    return { messageId: record.id, channelId, guildId }
}

function checkMemberOption(member: unknown): WireMember | undefined {
    if (member === undefined) return undefined
    if (
        typeof member !== "object" ||
        member === null ||
        Array.isArray(member) ||
        typeof (member as { user?: unknown }).user !== "object" ||
        (member as { user?: unknown }).user === null ||
        !isDecimalId((member as { user: { id?: unknown } }).user.id)
    )
        throw new ConfigurationError("configuration", "Test reaction member must be a wire member object with a user")
    return member as WireMember
}

function stripMessageMemberFields(member: WireMember): Omit<WireMember, "guild_id" | "user"> {
    const { guild_id: _, user: __, ...rest } = member
    return rest
}

/** The wire fields a test sets itself, leaving out ones it set to undefined */
function definedFields(overrides: TestSayOptions["message"]): Partial<WireMessage> {
    return Object.fromEntries(
        Object.entries(overrides ?? {}).filter(([key, value]) => key !== "content" && value !== undefined),
    )
}

function firstDefined<T>(values: readonly (T | undefined)[]): T | undefined {
    for (const value of values) if (value !== undefined) return value
    return undefined
}

function buildReactionDispatch(input: {
    readonly world: TestWorld | undefined
    readonly fixtures: Fixtures
    readonly resolvedTarget: {
        readonly messageId: string
        readonly channelId?: string | undefined
        readonly guildId?: string | undefined
    }
    readonly emojiWire: { readonly name: string; readonly id?: string; readonly animated?: boolean }
    readonly options: TestReactOptions | undefined
    readonly personaName: TestReactOptions["persona"]
    readonly explicitMember: WireMember | undefined
}): Record<string, unknown> & { readonly user_id: string } {
    const { world, fixtures, resolvedTarget, emojiWire, options, personaName, explicitMember } = input
    const persona = world === undefined ? undefined : world.personas[personaName ?? "owner"]
    const storedMessage = world?.messages.get(resolvedTarget.messageId)
    const userId = firstDefined([options?.userId, persona?.user.id, fixtures.ids.user])!
    const channelId = firstDefined([
        options?.channelId,
        resolvedTarget.channelId,
        storedMessage?.channel_id,
        persona?.channelId,
        fixtures.ids.channel,
    ])!
    const isDmChannel = world !== undefined && world.dmChannels.has(channelId)
    const fallbackGuildId = firstDefined([
        resolvedTarget.guildId,
        storedMessage?.guild_id,
        persona?.guildId,
        world?.guild.id,
        fixtures.ids.guild,
    ])
    const guildId = options?.guildId ?? (isDmChannel ? undefined : fallbackGuildId)
    const defaultMember =
        options?.userId !== undefined
            ? world?.members.get(options.userId)
            : firstDefined([persona?.member, world?.members.get(userId)])
    const member = guildId === undefined ? undefined : (explicitMember ?? defaultMember)
    return {
        user_id: userId,
        channel_id: channelId,
        message_id: resolvedTarget.messageId,
        emoji: emojiWire,
        ...(guildId === undefined ? {} : { guild_id: guildId }),
        ...(member !== undefined && member.user.id === userId ? { member } : {}),
    }
}

function resolvePersonaName(
    personaName: unknown,
    world: TestWorld | undefined,
    verb: "say" | "react",
): string | undefined {
    if (personaName === undefined) return undefined
    if (typeof personaName !== "string" || personaName.length === 0)
        throw new ConfigurationError(
            "configuration",
            `Test ${verb} persona must be "owner", "moderator", "member", "dm" or a custom persona name`,
        )
    if (world === undefined)
        throw new ConfigurationError("configuration", `Test ${verb} persona requires an attached test world`, {
            hint: "Pass world: true (or a TestWorld) to createTestBot",
        })
    if (!Object.hasOwn(world.personas, personaName)) {
        const available = Object.keys(world.personas)
            .map((name) => JSON.stringify(name))
            .join(", ")
        throw new ConfigurationError(
            "configuration",
            `Unknown test ${verb} persona ${JSON.stringify(personaName)}. Available personas: ${available}`,
        )
    }
    return personaName
}

function validateReactOptions(
    options: TestReactOptions | undefined,
    world: TestWorld | undefined,
): {
    readonly timeoutMs: number | undefined
    readonly action: "add" | "remove"
    readonly personaName: string | undefined
    readonly explicitMember: WireMember | undefined
} {
    const timeoutMs = waitTimeout(options, [
        "timeoutMs",
        "action",
        "persona",
        "userId",
        "channelId",
        "guildId",
        "member",
    ])
    const action = options?.action ?? "add"
    if (action !== "add" && action !== "remove")
        throw new ConfigurationError("configuration", 'Test reaction action must be "add" or "remove"')
    const personaName = resolvePersonaName(options?.persona, world, "react")
    if (options?.userId !== undefined && !isDecimalId(options.userId))
        throw new ConfigurationError("configuration", "Test reaction userId must be a decimal snowflake string")
    if (options?.channelId !== undefined && !isDecimalId(options.channelId))
        throw new ConfigurationError("configuration", "Test reaction channelId must be a decimal snowflake string")
    if (options?.guildId !== undefined && !isDecimalId(options.guildId))
        throw new ConfigurationError("configuration", "Test reaction guildId must be a decimal snowflake string")
    const explicitMember = checkMemberOption(options?.member)
    return { timeoutMs, action, personaName, explicitMember }
}

function decodeSegment(raw: string): string {
    try {
        return decodeURIComponent(raw)
    } catch {
        // allow-silent: Preserve malformed URL-encoded path segments verbatim in test summaries
        return raw
    }
}

function auditReasonFromRequest(request: TestRequest): string | undefined {
    if (typeof request.body === "object" && request.body !== null && !Array.isArray(request.body)) {
        const reason = (request.body as { reason?: unknown }).reason
        if (typeof reason === "string" && reason.length > 0) return reason
    }
    const header = request.headers["x-audit-log-reason"]
    if (typeof header === "string" && header.length > 0) return decodeSegment(header)
    return undefined
}

interface MutableTurnSummary {
    readonly replies: WireMessage[]
    readonly edits: WireMessage[]
    readonly deletions: TestTurnDeletion[]
    readonly reactions: TestTurnReaction[]
    readonly roleChanges: TestTurnRoleChange[]
    readonly channelEdits: TestTurnChannelEdit[]
    readonly bans: TestTurnBan[]
    readonly kicks: TestTurnKick[]
}

function selectChunkMembers(
    members: ReadonlyMap<string, WireMember>,
    data: Record<string, unknown>,
): { readonly selected: WireMember[]; readonly notFound: string[] } {
    const selected: WireMember[] = []
    const notFound: string[] = []
    if (Array.isArray(data.user_ids)) {
        const seen = new Set<string>()
        for (const id of data.user_ids) {
            if (typeof id !== "string" || seen.has(id)) continue
            seen.add(id)
            const member = members.get(id)
            if (member !== undefined) selected.push(member)
            else notFound.push(id)
        }
        return { selected, notFound }
    }
    const query = typeof data.query === "string" ? data.query.toLowerCase() : ""
    const limit =
        typeof data.limit === "number" && Number.isSafeInteger(data.limit) && data.limit > 0 ? data.limit : undefined
    for (const member of members.values()) {
        if (query.length > 0) {
            const username = member.user.username.toLowerCase()
            const globalName = (member.user.global_name ?? "").toLowerCase()
            const nick = (member.nick ?? "").toLowerCase()
            if (!username.includes(query) && !globalName.includes(query) && !nick.includes(query)) continue
        }
        selected.push(member)
        if (limit !== undefined && selected.length >= limit) break
    }
    return { selected, notFound }
}

function recordMessageTurnRequest(req: TestRequest, summary: MutableTurnSummary): boolean {
    const { method, path, sentMessage, editedMessage } = req
    if (sentMessage) {
        summary.replies.push(sentMessage)
        return true
    }
    if (editedMessage) {
        summary.edits.push(editedMessage)
        return true
    }
    const singleDelete = method === "DELETE" ? /^\/channels\/([^/]+)\/messages\/([^/]+)$/.exec(path) : null
    if (singleDelete) {
        summary.deletions.push(Object.freeze({ channelId: singleDelete[1]!, messageId: singleDelete[2]! }))
        return true
    }
    const bulkDelete = method === "POST" ? /^\/channels\/([^/]+)\/messages\/bulk-delete$/.exec(path) : null
    if (bulkDelete) {
        const rawIds =
            typeof req.body === "object" && req.body !== null && !Array.isArray(req.body)
                ? (req.body as { message_ids?: unknown }).message_ids
                : undefined
        if (Array.isArray(rawIds)) {
            for (const id of rawIds)
                if (typeof id === "string")
                    summary.deletions.push(Object.freeze({ channelId: bulkDelete[1]!, messageId: id }))
        }
        return true
    }
    return false
}

function recordReactionTurnRequest(req: TestRequest, summary: MutableTurnSummary): boolean {
    const { method, path } = req
    const reactionUser =
        method === "PUT" || method === "DELETE"
            ? /^\/channels\/([^/]+)\/messages\/([^/]+)\/reactions\/([^/]+)\/([^/]+)$/.exec(path)
            : null
    if (reactionUser) {
        summary.reactions.push(
            Object.freeze({
                channelId: reactionUser[1]!,
                messageId: reactionUser[2]!,
                emoji: decodeSegment(reactionUser[3]!),
                action: method === "PUT" ? "add" : "remove",
                userId: reactionUser[4]!,
            }),
        )
        return true
    }
    const reactionEmojiClear =
        method === "DELETE" ? /^\/channels\/([^/]+)\/messages\/([^/]+)\/reactions\/([^/]+)$/.exec(path) : null
    if (reactionEmojiClear) {
        summary.reactions.push(
            Object.freeze({
                channelId: reactionEmojiClear[1]!,
                messageId: reactionEmojiClear[2]!,
                emoji: decodeSegment(reactionEmojiClear[3]!),
                action: "clear",
            }),
        )
        return true
    }
    const reactionAllClear =
        method === "DELETE" ? /^\/channels\/([^/]+)\/messages\/([^/]+)\/reactions$/.exec(path) : null
    if (reactionAllClear) {
        summary.reactions.push(
            Object.freeze({
                channelId: reactionAllClear[1]!,
                messageId: reactionAllClear[2]!,
                emoji: "",
                action: "clearAll",
            }),
        )
        return true
    }
    return false
}

function recordGuildTurnRequest(req: TestRequest, summary: MutableTurnSummary): void {
    const { method, path } = req
    const memberRole =
        method === "PUT" || method === "DELETE"
            ? /^\/guilds\/([^/]+)\/members\/([^/]+)\/roles\/([^/]+)$/.exec(path)
            : null
    if (memberRole) {
        summary.roleChanges.push(
            Object.freeze({
                guildId: memberRole[1]!,
                userId: memberRole[2]!,
                roleId: memberRole[3]!,
                action: method === "PUT" ? "add" : "remove",
            }),
        )
        return
    }
    const memberPatch = method === "PATCH" ? /^\/guilds\/([^/]+)\/members\/([^/]+)$/.exec(path) : null
    if (memberPatch) {
        const roles =
            typeof req.body === "object" && req.body !== null && !Array.isArray(req.body)
                ? (req.body as { roles?: unknown }).roles
                : undefined
        if (Array.isArray(roles))
            summary.roleChanges.push(
                Object.freeze({
                    guildId: memberPatch[1]!,
                    userId: memberPatch[2]!,
                    roleIds: Object.freeze(roles.filter((id): id is string => typeof id === "string")),
                    action: "set",
                }),
            )
        return
    }
    const channelPatch = method === "PATCH" ? /^\/channels\/([^/]+)$/.exec(path) : null
    if (channelPatch) {
        summary.channelEdits.push(Object.freeze({ channelId: channelPatch[1]!, action: "edit", body: req.body }))
        return
    }
    const channelOverwrite =
        method === "PUT" || method === "DELETE" ? /^\/channels\/([^/]+)\/permissions\/([^/]+)$/.exec(path) : null
    if (channelOverwrite) {
        summary.channelEdits.push(
            Object.freeze({
                channelId: channelOverwrite[1]!,
                action: method === "PUT" ? "setOverwrite" : "removeOverwrite",
                overwriteId: channelOverwrite[2]!,
                ...(method === "PUT" ? { body: req.body } : {}),
            }),
        )
        return
    }
    const banRoute = method === "PUT" || method === "DELETE" ? /^\/guilds\/([^/]+)\/bans\/([^/]+)$/.exec(path) : null
    if (banRoute) {
        const reason = auditReasonFromRequest(req)
        summary.bans.push(
            Object.freeze({
                guildId: banRoute[1]!,
                userId: banRoute[2]!,
                action: method === "PUT" ? "ban" : "unban",
                ...(reason === undefined ? {} : { reason }),
            }),
        )
        return
    }
    const kickRoute = method === "DELETE" ? /^\/guilds\/([^/]+)\/members\/([^/]+)$/.exec(path) : null
    if (kickRoute) {
        const reason = auditReasonFromRequest(req)
        summary.kicks.push(
            Object.freeze({
                guildId: kickRoute[1]!,
                userId: kickRoute[2]!,
                ...(reason === undefined ? {} : { reason }),
            }),
        )
    }
}

interface ParsedReplayEntry {
    readonly type: string
    readonly payload: unknown
    readonly delayMs: number | undefined
    readonly atMs: number | undefined
    readonly shardId: number | undefined
}

function parseReplayEntries(events: unknown): readonly ParsedReplayEntry[] {
    if (
        events === null ||
        events === undefined ||
        typeof events !== "object" ||
        !(Symbol.iterator in (events as object))
    )
        throw new ConfigurationError(
            "configuration",
            "Test replay events must be an array or iterable of event objects",
        )
    const entries: ParsedReplayEntry[] = []
    let index = 0
    for (const raw of events as Iterable<unknown>) {
        if (typeof raw !== "object" || raw === null || Array.isArray(raw))
            throw new ConfigurationError("configuration", `Test replay event at index ${index} must be an object`)
        const entry = raw as TestReplayEvent & Record<string, unknown>
        const type = entry.event ?? entry.type ?? entry.t
        if (typeof type !== "string" || !/^[A-Z0-9_]+$/.test(type))
            throw new ConfigurationError(
                "event",
                `Test replay event at index ${index} must provide an upper-case Fluxer dispatch name in event, type or t`,
            )
        if (type === "READY" || type === "RESUMED")
            throw new ConfigurationError("event", `Test replay cannot emit reserved handshake dispatch ${type}`)
        if (entry.delayMs !== undefined && entry.atMs !== undefined)
            throw new ConfigurationError(
                "configuration",
                `Test replay event at index ${index} cannot set both delayMs and atMs`,
            )
        if (
            entry.delayMs !== undefined &&
            (typeof entry.delayMs !== "number" || !Number.isFinite(entry.delayMs) || entry.delayMs < 0)
        )
            throw new ConfigurationError(
                "configuration",
                `Test replay event delayMs at index ${index} must be a non-negative finite number`,
            )
        if (
            entry.atMs !== undefined &&
            (typeof entry.atMs !== "number" || !Number.isFinite(entry.atMs) || entry.atMs < 0)
        )
            throw new ConfigurationError(
                "configuration",
                `Test replay event atMs at index ${index} must be a non-negative finite number`,
            )
        if (entry.shardId !== undefined && (!Number.isSafeInteger(entry.shardId) || entry.shardId < 0))
            throw new ConfigurationError(
                "shardIds",
                `Test replay event shardId at index ${index} must be a non-negative integer`,
            )
        const payload = entry.payload !== undefined ? entry.payload : entry.d
        entries.push({
            type,
            payload,
            delayMs: entry.delayMs,
            atMs: entry.atMs,
            shardId: entry.shardId,
        })
        index++
    }
    return entries
}

/** The default test client's own test settings, which the native test client does not accept */
export const defaultTestSettingKeys: readonly string[] = ["clock"]

/**
 * The controls of a manual test clock that advance drives: The current time, the earliest pending deadline and a move
 * that resumes every sleep due by the new time
 */
export interface TestTime {
    now(): number
    nextDeadline(): number | undefined
    moveTo(time: number): void
}

function readWorldTime(time: TestTime | undefined, now = Date.now): () => number {
    return time === undefined ? now : () => time.now()
}

/**
 * Reject option keys that a test client does not accept, before any client exists. Transport and instance get their
 * own explanation, because the test client owns them, and so does a clock setting on a native test client. Any other
 * unknown key gets createClient's closest-name hint, listing the client keys a test client accepts, the test settings
 * and extraKeys, such as the runBot keys of createTestBot
 */
export function checkTestOptionKeys(options: object, extraKeys: readonly string[] = []): void {
    const { transport, instance } = options as { transport?: unknown; instance?: unknown }
    if (transport !== undefined || instance !== undefined)
        throw new ConfigurationError(
            "configuration",
            "Test clients own the transport and instance options, so neither may be supplied",
            { hint: "Remove transport and instance. Test clients always use hosted Fluxer endpoints in memory" },
        )
    if (Object.hasOwn(options, "clock") && !extraKeys.includes("clock"))
        throw new ConfigurationError("configuration", "The native test client has no clock option", {
            hint: "It follows the Effect Clock it is created with. Provide TestClock from effect/testing and move it with TestClock.adjust",
        })
    const supported = [
        ...clientOptionKeys.filter((key) => key !== "transport" && key !== "instance"),
        ...testSettingKeys,
        ...extraKeys,
    ]
    const unsupported = Object.keys(options).find(
        (key) => !supported.includes(key) && key !== "transport" && key !== "instance",
    )
    if (unsupported !== undefined)
        throw new ConfigurationError("configuration", `Unsupported option ${JSON.stringify(unsupported)}`, {
            hint: unsupportedKeyHint(unsupported, supported),
        })
}

/**
 * Reject the manual clock for a client that owns more than one shard, because the SDK spaces those shards' Identify
 * commands on the clock, so ready would wait for an advance. Automatic sharding is rejected too, because its plan can
 * hold several shards. Malformed sharding settings are left to client creation
 */
function checkManualClockShards(sharding: unknown) {
    let automatic = sharding === "auto"
    let local = 1
    if (typeof sharding === "object" && sharding !== null) {
        const { totalShards, shardIds } = sharding as { totalShards?: unknown; shardIds?: unknown }
        automatic = totalShards === "auto"
        local = Array.isArray(shardIds) ? shardIds.length : typeof totalShards === "number" ? totalShards : 1
    }
    if (automatic || local > 1)
        throw new ConfigurationError(
            "sharding",
            "The manual test clock supports one local shard and no automatic sharding",
            {
                hint: 'Pass one shardId, such as sharding: { totalShards: 2, shardIds: [1] }, or use clock: "real"',
            },
        )
}

/** The in-memory transport, records and fixtures owned by one test client */
export class TestHarness {
    readonly fixtures: Fixtures
    readonly world: TestWorld | undefined
    readonly http: TestHttp
    readonly gateway: TestGatewayTransport
    readonly #records: LogRecord[] = []
    /** Every Error and Fatal record of the client, captured before its logging thresholds and deduplication */
    readonly #errors: LogRecord[] = []
    /** Unhandled failure records that failures() returned or shutdown already reported */
    readonly #observed = new WeakSet<LogRecord>()
    /** Pending idle waits, failed with ClientClosedError when the harness closes */
    readonly #idleWaits = new Set<(error: unknown) => void>()
    readonly #callerSinks: readonly LogSink[]
    /** The client's logger, which masks, filters and reports sink failures for test transport records. Set when the
     * client exists, and no request can come before that
     */
    #logger: TestLogger | undefined
    #closed = false
    /** Whether an external fake clock (such as Effect TestClock) drives this client's timers */
    readonly #fakeClock: boolean
    /** Shard session and guild pairs already seeded with GUILD_CREATE under syncGateway */
    readonly #syncedGuildSessions = new Set<string>()
    /** Deferred syncGateway dispatch timers, counted by idle and cleared on close */
    readonly #syncTimers = new Set<ReturnType<typeof setImmediate>>()
    /** The manual clock that advance moves, or undefined for a client on real time */
    readonly #time: TestTime | undefined
    readonly #worldNow: () => number
    #detachWorld: (() => void) | undefined
    /** The advance in progress, so a later call starts once it has finished */
    #advancing: Promise<void> = Promise.resolve()

    /**
     * Check the test options and build the fake transport. createTime makes the manual clock when the options select
     * clock "manual", and only the default test client passes it
     */
    constructor(
        options: object,
        createTime?: () => TestTime,
        runtime?: { readonly fakeClock?: boolean; readonly now?: () => number },
    ) {
        if (typeof options !== "object" || options === null)
            throw new ConfigurationError("configuration", "Test client options must be an object")
        checkTestOptionKeys(options, createTime === undefined ? [] : defaultTestSettingKeys)
        this.#fakeClock = runtime?.fakeClock === true
        const { user, heartbeatIntervalMs = defaultHeartbeatIntervalMs, world: rawWorld } = options as TestSettings
        const clock = (options as { clock?: unknown }).clock
        if (clock !== undefined && clock !== "real" && clock !== "manual")
            throw new ConfigurationError("configuration", 'Test clock must be "real" or "manual"')
        if (clock === "manual") checkManualClockShards((options as { sharding?: unknown }).sharding)
        this.#time = clock === "manual" ? createTime?.() : undefined
        this.#worldNow = readWorldTime(this.#time, runtime?.now)
        if (
            !Number.isSafeInteger(heartbeatIntervalMs) ||
            heartbeatIntervalMs < 1 ||
            heartbeatIntervalMs > 2_147_483_647
        )
            throw new ConfigurationError(
                "configuration",
                "Test heartbeatIntervalMs must be an integer from 1 through 2,147,483,647",
            )
        if (user !== undefined && (typeof user !== "object" || user === null || typeof user.id !== "string"))
            throw new ConfigurationError("configuration", "Test user must be a wire user object with a string id")
        this.world = resolveTestWorld(rawWorld, user)
        this.fixtures = this.world?.fixtures ?? createFixtures()
        const logging = (options as { logging?: unknown }).logging
        const sink = typeof logging === "object" && logging !== null ? (logging as LoggingOptions).sink : undefined
        this.#callerSinks = typeof sink === "function" ? [sink] : Array.isArray(sink) ? (sink as LogSink[]) : []
        const bot = user ?? this.world?.botUser ?? this.fixtures.botUser()
        this.http = new TestHttp((record) => this.#record(record), { fixtures: this.fixtures, author: bot })
        this.gateway = new TestGatewayTransport({
            user: bot,
            heartbeatIntervalMs,
            record: (record) => this.#record(record),
        })
        this.#installDefaultMemberChunkResponder()
    }

    /** Whether close() has run on this harness */
    get isClosed(): boolean {
        return this.#closed
    }

    /**
     * Install a default opcode-8 Request Guild Members responder backed by the attached TestWorld.
     * Registered during construction so any caller-registered gateway.onCommand(8, ...) overrides it automatically
     */
    #installDefaultMemberChunkResponder() {
        const world = this.world
        if (world === undefined) return
        this.gateway.onCommand(Opcode.requestGuildMembers, (command, controls) => {
            if (typeof command.d !== "object" || command.d === null || Array.isArray(command.d)) return
            const data = command.d as Record<string, unknown>
            const guildId = typeof data.guild_id === "string" ? data.guild_id : undefined
            const guild = guildId === undefined ? undefined : world.getGuild(guildId)
            if (guildId === undefined || guild === undefined) return
            const nonce = typeof data.nonce === "string" ? data.nonce : undefined
            const includePresences = data.presences === true
            const { selected, notFound } = selectChunkMembers(guild.members, data)
            const chunkSize = 1_000
            const chunkCount = Math.max(1, Math.ceil(selected.length / chunkSize))
            for (let index = 0; index < chunkCount; index++) {
                const slice = selected.slice(index * chunkSize, (index + 1) * chunkSize).map((member) => {
                    const { guild_id: _, ...chunkMember } = member
                    return chunkMember
                })
                const isLast = index === chunkCount - 1
                controls.emit("GUILD_MEMBERS_CHUNK", {
                    guild_id: guildId,
                    members: slice,
                    chunk_index: index,
                    chunk_count: chunkCount,
                    ...(isLast && notFound.length > 0 ? { not_found: notFound } : {}),
                    ...(includePresences ? { presences: [] } : {}),
                    ...(nonce !== undefined ? { nonce } : {}),
                })
            }
        })
    }

    /**
     * When the attached TestWorld enables syncGateway, dispatch GUILD_CREATE once per connected shard session for each
     * seeded community owned by that shard and wait until the client processes them into its caches and handlers
     */
    async syncReadyGuilds(work: () => TestClientWork, signal?: AbortSignal): Promise<void> {
        if (!this.world?.syncGateway || this.#closed) return
        const sessions = this.gateway.connectedSessions()
        let emitted = false
        for (const [guildId] of this.world.guilds) {
            for (const session of sessions) {
                const targetShard = guildShardId(guildId, session.totalShards)
                if (targetShard !== session.shardId) continue
                const key = `${session.sessionId}:${guildId}`
                if (this.#syncedGuildSessions.has(key)) continue
                this.#syncedGuildSessions.add(key)
                if (
                    this.gateway.emitIfSubscribed("GUILD_CREATE", this.world.guildCreate(guildId), {
                        shardId: session.shardId,
                        ignoreDisconnected: true,
                    })
                )
                    emitted = true
            }
        }
        if (emitted) await this.#settled(work, undefined, signal, this.#time !== undefined || this.#fakeClock)
    }

    /** Client options with the fake transport, a default token and log capture added to the caller's settings */
    clientOptions<O extends object>(options: O): O & { readonly token: string; readonly transport: TransportOptions } {
        const {
            user: _,
            heartbeatIntervalMs: __,
            world: ___,
            clock: ____,
            ...client
        } = options as O & TestSettings & { readonly clock?: unknown }
        const logging = (client as { logging?: unknown }).logging
        const gateway = (client as { gateway?: unknown }).gateway
        // Under an external fake clock such as Effect TestClock, jumping time across multiple heartbeats does not wait
        // for libuv zstd threadpool callbacks, so downgrade zstd-stream to uncompressed JSON frames cleanly
        const adjustedGateway =
            this.#fakeClock &&
            typeof gateway === "object" &&
            gateway !== null &&
            !Array.isArray(gateway) &&
            (gateway as { compress?: unknown }).compress === "zstd-stream"
                ? { ...gateway, compress: false }
                : gateway
        const capture: LogSink = (record) => {
            this.#records.push(record)
        }
        const sink = (logging as { sink?: unknown } | undefined)?.sink
        return {
            ...client,
            ...(gateway === undefined ? {} : { gateway: adjustedGateway }),
            token: (options as TestSettings).token ?? fixtureToken,
            transport: { fetch: this.http.fetch, webSocket: this.gateway.webSocket },
            // Malformed logging settings pass through unchanged, so client creation reports them as usual
            logging:
                logging === undefined
                    ? { sink: capture }
                    : typeof logging !== "object" || logging === null || Array.isArray(logging)
                      ? logging
                      : {
                            ...logging,
                            sink:
                                sink === undefined
                                    ? capture
                                    : typeof sink === "function"
                                      ? [sink, capture]
                                      : Array.isArray(sink) && sink.length > 0
                                        ? [...(sink as unknown[]), capture]
                                        : sink,
                        },
        } as O & { readonly token: string; readonly transport: TransportOptions }
    }

    /** Log records captured so far, in order */
    logs(): readonly LogRecord[] {
        return Object.freeze([...this.#records])
    }

    /**
     * Record an Error or Fatal record of the client before its thresholds and deduplication. Each entry point sets
     * this as the client logger's errorTap, so a quiet logging level cannot hide a failure from failures() or shutdown
     */
    readonly captureError = (record: LogRecord) => {
        this.#errors.push(record)
    }

    /** Unhandled failure records so far, in order. Returning them marks them as observed by the test */
    failures(): readonly LogRecord[] {
        const failures = this.#errors.filter(unhandledFailure)
        for (const record of failures) this.#observed.add(record)
        return Object.freeze(failures)
    }

    /** Throw UnhandledTestFailuresError for unhandled failures the test has not observed, then mark them observed */
    checkFailures() {
        const unobserved = this.#errors.filter((record) => unhandledFailure(record) && !this.#observed.has(record))
        if (unobserved.length === 0) return
        for (const record of unobserved) this.#observed.add(record)
        throw new UnhandledTestFailuresError(unobserved)
    }

    /**
     * Resolve once the client has no running handler, scheduled task run, REST request or unanswered test request and
     * produced no new log record, request or gateway command for several event loop turns. A scheduled task waiting for
     * its time does not count, so a test advances the manual clock or waits for its delay before checking its work
     */
    idle(work: () => TestClientWork, options: TestWaitOptions | undefined, signal?: AbortSignal): Promise<void> {
        const timeoutMs = waitTimeout(options)
        if (this.#closed) return Promise.reject(new ClientClosedError())
        return this.#settled(work, timeoutMs, signal, false)
    }

    /**
     * Wait as idle does. With waiting set, running work that stays quiet for blockedTurns turns, with no test request
     * awaiting its response and every running handler and task run awaiting an SDK call, also counts as settled,
     * because only moving the manual clock or the test can let it continue. A run awaiting anything else, such as the
     * application's own I/O, keeps the wait going as idle's does
     */
    #settled(
        work: () => TestClientWork,
        timeoutMs: number | undefined,
        signal: AbortSignal | undefined,
        waiting: boolean,
    ): Promise<void> {
        const state = () => {
            const {
                diagnostics: { events, rest, gatewayRequests },
                runningTasks,
                pendingHandlers,
                pendingGatewayFrames,
                callbacksOutsideSdk,
            } = work()
            return {
                busy:
                    events.activeHandlers +
                        pendingHandlers +
                        pendingGatewayFrames +
                        rest.activeRequests +
                        rest.queuedRequests +
                        gatewayRequests.activeRequests +
                        runningTasks >
                    0,
                pendingGatewayFrames,
                inSdk: callbacksOutsideSdk === 0,
            }
        }
        const activity = () => `${this.#records.length}:${this.http.requestCount}:${this.gateway.commandCount}`
        return timedWait<void>("idle", timeoutMs, signal, (settle) => {
            let quiet = 0
            // Quiet turns in which work was still running, counted only by advance
            let blocked = 0
            let stalled = 0
            let last = activity()
            let unchanged = 0
            let immediate: ReturnType<typeof setImmediate> | undefined
            let timer: ReturnType<typeof setTimeout> | undefined
            // Set by a global setImmediate callback, which Effect fibers also run on. A turn in which it did not run
            // proves nothing, because fake timers that replace setImmediate stop every fiber, so it is never counted as quiet
            let turned = false
            const turn = () => {
                turned = true
            }
            const fail = (error: unknown) => settle({ error })
            // Schedule both callbacks in order so the real immediate observes a full turn even with fake timers
            const schedule = () => {
                globalThis.setImmediate(turn)
                immediate = setImmediate(check)
            }
            const check = () => {
                const now = activity()
                const still =
                    turned &&
                    now === last &&
                    this.http.inFlight === 0 &&
                    this.gateway.inFlight === 0 &&
                    this.#syncTimers.size === 0
                const { busy, pendingGatewayFrames, inSdk } = still
                    ? state()
                    : { busy: true, pendingGatewayFrames: 1, inSdk: false }
                const settledNow = still && pendingGatewayFrames === 0
                quiet = settledNow && !busy ? quiet + 1 : 0
                blocked = waiting && settledNow && inSdk ? blocked + 1 : 0
                stalled = turned ? 0 : stalled + 1
                unchanged = now === last && busy ? unchanged + 1 : 0
                last = now
                if (quiet >= idleTurns || blocked >= blockedTurns) return settle({ value: undefined })
                if (stalled >= idleTurns)
                    return fail(
                        new ConfigurationError("configuration", "Test idle cannot settle while setImmediate is faked", {
                            hint: 'The SDK runs on setImmediate. Leave it real, for example vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })',
                        }),
                    )
                turned = false
                // In-memory work normally settles in a few turns. Avoid spinning a core while waiting for user I/O
                if (unchanged >= blockedTurns) timer = setTimeout(schedule, 1)
                else schedule()
            }
            schedule()
            this.#idleWaits.add(fail)
            return () => {
                clearImmediate(immediate)
                clearTimeout(timer)
                this.#idleWaits.delete(fail)
            }
        })
    }

    /** The manual clock of this client, or undefined when it runs on real time */
    get time(): TestTime | undefined {
        return this.#time
    }

    /**
     * Move the manual clock forward by ms. The clock stops at each pending deadline up to the target in order, and
     * waits there until the client settles as idle does, so work a woken timer starts runs before the next deadline,
     * including timers it sets on the way. It then moves to the target and settles once more. Work that keeps running
     * but stays quiet for blockedTurns turns, with no test request awaiting its response and every running handler and
     * task run awaiting an SDK call, counts as waiting for the clock, so a request in a rate limit wait or a handler
     * awaiting waitFor cannot hold the clock still, while a handler awaiting its own I/O keeps the clock where it is.
     * Calls run one after another. Misuse throws synchronously, and a closed harness rejects with ClientClosedError
     */
    advance(work: () => TestClientWork, ms: number): Promise<void> {
        return this.#advance(work, ms, undefined, undefined)
    }

    #advance(
        work: () => TestClientWork,
        ms: number,
        remainingTimeout: (() => number | undefined) | undefined,
        signal: AbortSignal | undefined,
    ): Promise<void> {
        const time = this.#time
        if (time === undefined)
            throw new ConfigurationError("configuration", "Test advance needs the manual test clock", {
                hint: 'Pass clock: "manual" to createTestBot or createTestClient',
            })
        if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0)
            throw new ConfigurationError(
                "configuration",
                "Test advance ms must be a finite number of milliseconds, 0 or more",
            )
        if (this.#closed) return Promise.reject(new ClientClosedError())
        const settled = () => {
            if (this.#closed) return Promise.reject(new ClientClosedError())
            if (signal?.aborted) return Promise.reject(signal.reason)
            return this.#settled(work, remainingTimeout?.(), signal, true)
        }
        const run = async () => {
            const target = time.now() + ms
            await settled()
            for (let next = time.nextDeadline(); next !== undefined && next <= target; next = time.nextDeadline()) {
                if (signal?.aborted) throw signal.reason
                time.moveTo(next)
                await settled()
            }
            if (signal?.aborted) throw signal.reason
            time.moveTo(target)
            await settled()
        }
        const advanced = this.#advancing.then(run, run)
        // allow-silent: The caller receives this advance's outcome, and the next advance only waits for it to finish
        this.#advancing = advanced.then(undefined, () => undefined)
        return advanced
    }

    /** Deliver one event from the test, which the attached world then knows about */
    emit(type: string, payload: unknown, options?: TestEmitOptions): void {
        this.gateway.emit(type, payload, options)
        if (this.world) observeDeliveredEvent(this.world, type, payload)
    }

    /**
     * Deliver a MESSAGE_CREATE from a human author, wait until the client settles as idle does, then return the
     * messages the client sent meanwhile. With the manual clock it settles as advance does at each stop, so work that
     * can continue only once the clock moves, such as a command awaiting waitFor, does not hold it forever.
     * Misuse and emitting before ready throw synchronously, as idle and emit do
     */
    say(
        work: () => TestClientWork,
        content: string,
        options: TestSayOptions | undefined,
        signal?: AbortSignal,
    ): Promise<readonly WireMessage[]> {
        const { timeoutMs, personaName, overrides } = this.#validateSayInputs(content, options)
        if (this.#closed) return Promise.reject(new ClientClosedError())
        const before = this.http.requestCount
        const message = this.#buildSayMessage(content, personaName, overrides)
        this.emit("MESSAGE_CREATE", message)
        return this.#settled(work, timeoutMs, signal, this.#time !== undefined).then(() =>
            this.http.sentMessages(this.http.requests(before)),
        )
    }

    /**
     * Deliver a MESSAGE_CREATE as say does, wait until the client settles, and summarize every successful bot reply,
     * edit, deletion, reaction, role change, channel edit, ban and kick recorded during the turn
     */
    turn(
        work: () => TestClientWork,
        content: string,
        options: TestSayOptions | undefined,
        signal?: AbortSignal,
    ): Promise<TestTurnResult> {
        const { timeoutMs, personaName, overrides } = this.#validateSayInputs(content, options)
        if (this.#closed) return Promise.reject(new ClientClosedError())
        const before = this.http.requestCount
        const message = this.#buildSayMessage(content, personaName, overrides)
        this.emit("MESSAGE_CREATE", message)
        return this.#settled(work, timeoutMs, signal, this.#time !== undefined).then(() =>
            this.#summarizeTurn(message, this.http.requests(before)),
        )
    }

    #validateSayInputs(content: string, options: TestSayOptions | undefined) {
        if (typeof content !== "string")
            throw new ConfigurationError("configuration", "Test say content must be a string")
        const timeoutMs = waitTimeout(options, ["timeoutMs", "message", "persona"])
        const overrides = options?.message
        if (
            overrides !== undefined &&
            (typeof overrides !== "object" || overrides === null || Array.isArray(overrides))
        )
            throw new ConfigurationError("configuration", "Test say message overrides must be an object of wire fields")
        const personaName = resolvePersonaName(options?.persona, this.world, "say")
        return { timeoutMs, personaName, overrides }
    }

    #summarizeTurn(message: WireMessage, requests: readonly TestRequest[]): TestTurnResult {
        const summary: MutableTurnSummary = {
            replies: [],
            edits: [],
            deletions: [],
            reactions: [],
            roleChanges: [],
            channelEdits: [],
            bans: [],
            kicks: [],
        }

        for (const req of requests) {
            const status = req.responseStatus
            if (req.outcome !== "success" || status === undefined || status < 200 || status >= 300) continue
            if (recordMessageTurnRequest(req, summary)) continue
            if (recordReactionTurnRequest(req, summary)) continue
            recordGuildTurnRequest(req, summary)
        }

        return Object.freeze({
            message,
            replies: Object.freeze(summary.replies),
            edits: Object.freeze(summary.edits),
            deletions: Object.freeze(summary.deletions),
            reactions: Object.freeze(summary.reactions),
            roleChanges: Object.freeze(summary.roleChanges),
            channelEdits: Object.freeze(summary.channelEdits),
            bans: Object.freeze(summary.bans),
            kicks: Object.freeze(summary.kicks),
        })
    }

    /**
     * Replay a sequence of recorded or scrubbed gateway dispatches deterministically, advancing the manual clock or
     * caller-provided clock hook between spaced entries and waiting for the client to settle
     */
    replay(
        work: () => TestClientWork,
        events: Iterable<TestReplayEvent>,
        options: TestReplayOptions | undefined,
        runtime?: {
            readonly signal?: AbortSignal | undefined
            readonly advanceClock?: ((ms: number) => Promise<void>) | undefined
        },
    ): Promise<void> {
        const signal = runtime?.signal
        const advanceClock = runtime?.advanceClock
        const timeoutMs = waitTimeout(options, ["timeoutMs", "intervalMs", "settleEach", "skipIgnored"])
        const intervalMs = options?.intervalMs
        if (
            intervalMs !== undefined &&
            (typeof intervalMs !== "number" || !Number.isFinite(intervalMs) || intervalMs < 0)
        )
            throw new ConfigurationError(
                "configuration",
                "Test replay intervalMs must be a non-negative finite number of milliseconds",
            )
        const settleEach = options?.settleEach ?? true
        if (typeof settleEach !== "boolean")
            throw new ConfigurationError("configuration", "Test replay settleEach must be a boolean")
        const skipIgnored = options?.skipIgnored ?? false
        if (typeof skipIgnored !== "boolean")
            throw new ConfigurationError("configuration", "Test replay skipIgnored must be a boolean")
        const parsed = parseReplayEntries(events)
        if (this.#closed) return Promise.reject(new ClientClosedError())
        const deadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs
        const remainingTimeout = (): number | undefined => {
            if (deadline === undefined) return undefined
            const left = deadline - performance.now()
            if (left <= 0) throw new TestTimeoutError("replay", timeoutMs!)
            return left
        }
        const rethrowReplayTimeout = (error: unknown): never => {
            if (timeoutMs !== undefined && error instanceof TestTimeoutError)
                throw new TestTimeoutError("replay", timeoutMs)
            throw error
        }
        const waitRealDelay = (ms: number): Promise<void> => {
            const left = remainingTimeout()
            const exceedsDeadline = left !== undefined && ms >= left
            const delayMs = exceedsDeadline ? left : ms
            return new Promise<void>((resolve, reject) => {
                if (this.#closed) return reject(new ClientClosedError())
                if (signal?.aborted) return reject(signal.reason)
                const cleanup = () => {
                    clearTimeout(timer)
                    this.#idleWaits.delete(fail)
                    signal?.removeEventListener("abort", onAbort)
                }
                const fail = (error: unknown) => {
                    cleanup()
                    reject(error)
                }
                const onAbort = () => fail(signal?.reason)
                const timer = setTimeout(() => {
                    cleanup()
                    if (exceedsDeadline) reject(new TestTimeoutError("replay", timeoutMs!))
                    else resolve()
                }, delayMs)
                this.#idleWaits.add(fail)
                signal?.addEventListener("abort", onAbort, { once: true })
            })
        }
        const settleReplay = async () => {
            try {
                await this.#settled(work, remainingTimeout(), signal, this.#time !== undefined || this.#fakeClock)
            } catch (error) {
                rethrowReplayTimeout(error)
            }
        }
        return (async () => {
            let elapsedMs = 0
            for (let index = 0; index < parsed.length; index++) {
                if (this.#closed) throw new ClientClosedError()
                if (signal?.aborted) throw signal.reason
                const entry = parsed[index]!
                let deltaMs = 0
                if (entry.atMs !== undefined) {
                    deltaMs = Math.max(0, entry.atMs - elapsedMs)
                    elapsedMs = Math.max(elapsedMs, entry.atMs)
                } else if (entry.delayMs !== undefined) {
                    deltaMs = entry.delayMs
                    elapsedMs += deltaMs
                } else if (index > 0 && intervalMs !== undefined && intervalMs > 0) {
                    deltaMs = intervalMs
                    elapsedMs += deltaMs
                }
                if (deltaMs > 0) {
                    if (this.#time !== undefined) {
                        try {
                            await this.#advance(work, deltaMs, remainingTimeout, signal)
                        } catch (error) {
                            rethrowReplayTimeout(error)
                        }
                    } else if (advanceClock !== undefined) {
                        remainingTimeout()
                        await advanceClock(deltaMs)
                        remainingTimeout()
                    } else await waitRealDelay(deltaMs)
                }
                if (this.#closed) throw new ClientClosedError()
                if (signal?.aborted) throw signal.reason
                const emitOptions = entry.shardId === undefined ? undefined : { shardId: entry.shardId }
                if (skipIgnored) this.gateway.emitIfSubscribed(entry.type, entry.payload, emitOptions)
                else this.gateway.emit(entry.type, entry.payload, emitOptions)
                if (this.world) observeDeliveredEvent(this.world, entry.type, entry.payload)
                if (settleEach) await settleReplay()
            }
            if (!settleEach && parsed.length > 0) await settleReplay()
        })()
    }

    #buildSayMessage(
        content: string,
        personaName: TestSayOptions["persona"],
        overrides: TestSayOptions["message"],
    ): WireMessage {
        // Fluxer normalizes typed content before delivery, so "!ping " arrives as "!ping"
        const normalizedContent = normalizeText(content)
        const persona = personaName !== undefined ? this.world!.personas[personaName] : this.world?.personas.owner
        if (persona === undefined) return this.fixtures.message({ ...overrides, content: normalizedContent })
        const sameAuthor = overrides?.author === undefined || overrides.author.id === persona.user.id
        const memberFields =
            persona.member !== undefined && sameAuthor && overrides?.member === undefined
                ? stripMessageMemberFields(persona.member)
                : undefined
        const built = this.fixtures.message({
            author: persona.user,
            channel_id: persona.channelId,
            ...(persona.guildId === undefined ? { guild_id: undefined } : { guild_id: persona.guildId }),
            ...(memberFields === undefined ? {} : { member: memberFields }),
            ...overrides,
            content: normalizedContent,
        })
        const described = { ...built, ...describePersonaMessage(this.world!, built), ...definedFields(overrides) }
        if (described.guild_id === undefined) {
            const { guild_id: _, ...dmMessage } = described
            return dmMessage
        }
        return described
    }

    /**
     * Deliver a MESSAGE_REACTION_ADD or MESSAGE_REACTION_REMOVE dispatch, synchronize attached world reaction state,
     * wait until the client settles as idle does, then return the messages the client sent meanwhile
     */
    react(
        work: () => TestClientWork,
        input: {
            readonly target: TestReactionTarget
            readonly emoji: string
            readonly options?: TestReactOptions | undefined
            readonly signal?: AbortSignal | undefined
        },
    ): Promise<readonly WireMessage[]> {
        const { target, emoji, options, signal } = input
        const resolvedTarget = parseReactionTarget(target)
        const parsedEmoji = parseTestReactionEmoji(emoji)
        if (parsedEmoji === undefined)
            throw new ConfigurationError(
                "configuration",
                "Test reaction emoji must be Unicode text, name:id, <:name:id> or <a:name:id>",
            )
        const { timeoutMs, action, personaName, explicitMember } = validateReactOptions(options, this.world)
        if (this.#closed) return Promise.reject(new ClientClosedError())
        const payload = buildReactionDispatch({
            world: this.world,
            fixtures: this.fixtures,
            resolvedTarget,
            emojiWire: parsedEmoji.wire,
            options,
            personaName,
            explicitMember,
        })
        const before = this.http.requestCount
        const eventType = action === "remove" ? "MESSAGE_REACTION_REMOVE" : "MESSAGE_REACTION_ADD"
        this.gateway.emit(eventType, payload, undefined)
        if (this.world) {
            observeDeliveredEvent(this.world, eventType, payload)
            // Unlike a delivered event, this is a new reaction on top of a total that the test seeded
            this.world.recordReaction(resolvedTarget.messageId, parsedEmoji.key, payload.user_id, action)
        }
        return this.#settled(work, timeoutMs, signal, this.#time !== undefined).then(() =>
            this.http.sentMessages(this.http.requests(before)),
        )
    }

    /**
     * Watch this client logger's Error and Fatal records, and route test transport records through its current
     * thresholds, credential masking and sink failure handling. Attach the world only after client creation succeeds
     * so invalid client options cannot leave a gateway or clock behind
     */
    attachLogger(logger: TestLogger) {
        logger.errorTap = this.captureError
        this.#logger = logger
        if (!this.world || this.#closed || this.#detachWorld) return
        const uninstall = this.world.install(this.http, {
            syncGateway: this.world.syncGateway,
            emit: (type, payload) => {
                if (this.#closed) return
                // Deliver syncGateway dispatches after the REST response settles, matching Fluxer's wire ordering
                const timer = setImmediate(() => {
                    this.#syncTimers.delete(timer)
                    if (this.#closed) return
                    this.gateway.emitIfSubscribed(type, payload, { ignoreDisconnected: true })
                })
                this.#syncTimers.add(timer)
            },
        })
        const detachClock = attachWorldClock(this.world, this.#worldNow)
        this.#detachWorld = () => {
            detachClock()
            uninstall()
        }
    }

    /** Record a test transport event in logs() and in caller sinks, at the client's current thresholds, masked and with
     * sink failures handled as SDK records are
     */
    #record(input: TestRecordInput) {
        const logger = this.#logger
        if (logger !== undefined && !logger.enabled(input.level, input.category)) return
        const secrets = logger?.secrets ?? []
        const mask = (text: string) => maskText(text, secrets)
        const { error, ...rest } = input
        const record: LogRecord = Object.freeze({
            time: new Date().toISOString(),
            ...rest,
            message: mask(input.message),
            ...(input.fields === undefined
                ? {}
                : {
                      fields: Object.fromEntries(
                          Object.entries(input.fields).map(([name, value]) => [
                              name,
                              typeof value === "string" ? mask(value) : value,
                          ]),
                      ),
                  }),
            ...(error === undefined ? {} : { error: errorInfo(error, "application", secrets) }),
        })
        this.#records.push(record)
        const failed = (error: unknown) => logger?.outputFailure(error)
        for (const sink of this.#callerSinks) {
            try {
                const result: unknown = sink(record)
                if (isThenable(result)) void Promise.resolve(result).then(undefined, failed)
            } catch (error) {
                failed(error)
            }
        }
    }

    /** Close the fake transport after the client shut down. Reports sockets the client left open */
    close() {
        if (this.#closed) return
        this.#closed = true
        this.#detachWorld?.()
        this.#detachWorld = undefined
        for (const timer of this.#syncTimers) clearImmediate(timer)
        this.#syncTimers.clear()
        this.http.close()
        for (const fail of this.#idleWaits) fail(new ClientClosedError())
        const open = this.gateway.close()
        if (open > 0)
            this.#record({
                level: "warn",
                category: "lifecycle",
                code: "testing.socketsLeftOpen",
                message: `The test client left ${open} gateway ${open === 1 ? "socket" : "sockets"} open after shutdown, so the test transport closed ${open === 1 ? "it" : "them"}`,
                fields: { sockets: open },
            })
    }
}
