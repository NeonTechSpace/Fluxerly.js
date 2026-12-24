/**
 * Seeded in-memory Fluxer server for offline testing, the CLI simulator and the browser playground.
 * Invariant: Zero Node.js, Effect or Buffer imports so browser bundles and default testing entry points share the exact
 * same world state, permission enforcement, role hierarchy and REST route handlers.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type { RestRoutes } from "#sdk/rest-routes"
import { AuditLogActions } from "../../audit-logs.js"
import { Permissions } from "../../guilds.js"
import { inputId, integerInRange } from "../decode/primitives.js"
import { parseEmbedColor } from "../embed-input.js"
import { groupRecipientIds } from "../group-dm.js"
import { normalizeText } from "../text-normalize.js"
import {
    createFixtures,
    fixtureTimestamp,
    type Fixtures,
    type WireAuditLogChange,
    type WireAuditLogEntry,
    type WireChannel,
    type WireDmChannel,
    type WireGuild,
    type WireGuildCreate,
    type WireMember,
    type WireMessage,
    type WirePermissionOverwrite,
    type WireRole,
    type WireThread,
    type WireUser,
} from "./fixtures.js"
import type {
    TestPersona,
    TestPersonaName,
    TestReplayEvent,
    TestRequest,
    TestResponse,
    TestWorld,
    TestWorldApplication,
    TestWorldBan,
    TestWorldCapabilitiesOptions,
    TestWorldCapabilityViolation,
    TestWorldChannelOverwrite,
    TestWorldDmChannel,
    TestWorldGuild,
    TestWorldGuildOptions,
    TestWorldHandledEvent,
    TestWorldInstallOptions,
    TestWorldOptions,
    TestWorldPersonaConfig,
    TestWorldReactionState,
    TestWorldRestTarget,
    TestWorldSnapshot,
} from "./types.js"
import {
    canManageWorldRole,
    canModerateWorldMember,
    checkCapabilityDeclaration,
    computeWorldMemberPermissions,
    hasAllPermissions,
    normalizeChannelOverwrite,
    parseWorldPermissionBits,
    readWireOverwrites,
} from "./world-permissions.js"

const testWorldBrand = Symbol.for("fluxerly.testing.world")
const clientClocks = new WeakMap<TestWorld, Array<() => number>>()

/** Use the latest attached client's clock for timeouts. Closing it restores any previous client of this world */
export function attachWorldClock(world: TestWorld, now: () => number): () => void {
    const clocks = clientClocks.get(world) ?? []
    clocks.push(now)
    clientClocks.set(world, clocks)
    return () => {
        const index = clocks.lastIndexOf(now)
        if (index >= 0) clocks.splice(index, 1)
        if (clocks.length === 0) clientClocks.delete(world)
    }
}

/** Supported option keys of {@link TestWorldOptions} */
export const testWorldOptionKeys: readonly string[] = Object.freeze([
    "fixtures",
    "guild",
    "botUser",
    "botPermissions",
    "botPosition",
    "roles",
    "overwrites",
    "channels",
    "threads",
    "members",
    "messages",
    "bans",
    "guilds",
    "personas",
    "enforcePermissions",
    "enforceCapabilities",
    "syncGateway",
])

/** Built-in persona keys seeded in every {@link TestWorld} */
export const testPersonaNames: readonly TestPersonaName[] = Object.freeze(["owner", "moderator", "member", "dm"])

/** Whether a value is one of the built-in {@link TestPersonaName} identifiers */
export function isTestPersonaName(value: unknown): value is TestPersonaName {
    return value === "owner" || value === "moderator" || value === "member" || value === "dm"
}

/** Whether a value is a {@link TestWorld} created by {@link createTestWorld} */
export function isTestWorld(value: unknown): value is TestWorld {
    return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[testWorldBrand] === true
}

const defaultBasePermissions =
    Permissions.ViewChannel | Permissions.SendMessages | Permissions.ReadMessageHistory | Permissions.AddReactions
const defaultBotPermissions =
    defaultBasePermissions | Permissions.EmbedLinks | Permissions.AttachFiles | Permissions.SendPolls
const defaultModPermissions =
    defaultBasePermissions |
    Permissions.KickMembers |
    Permissions.BanMembers |
    Permissions.ManageMessages |
    Permissions.ModerateMembers

const decimalIdPattern = /^(0|[1-9][0-9]*)$/
const customMarkupPattern = /^<(a)?:([A-Za-z0-9_-]{1,32}):(0|[1-9][0-9]*)>$/
const customColonPattern = /^([A-Za-z0-9_-]{1,32}):(0|[1-9][0-9]*)$/
const fixtureEpochMs = Date.parse(fixtureTimestamp)

/** Parsed reaction emoji ready for gateway dispatches and canonical world reaction storage */
export interface ParsedTestReactionEmoji {
    /** Canonical key used in REST paths and world reaction maps, such as "👍" or "fire:123" */
    readonly key: string
    /** Wire emoji object carried by MESSAGE_REACTION_ADD and MESSAGE_REACTION_REMOVE */
    readonly wire: {
        readonly name: string
        readonly id?: string
        readonly animated?: boolean
    }
}

/**
 * Parse a Unicode emoji, "name:id", "<:name:id>" or "<a:name:id>" string into a canonical key and wire emoji object.
 * Returns undefined for invalid or malformed inputs
 */
export function parseTestReactionEmoji(raw: string): ParsedTestReactionEmoji | undefined {
    if (typeof raw !== "string") return undefined
    const trimmed = raw.trim()
    if (trimmed.length === 0) return undefined
    const markup = customMarkupPattern.exec(trimmed)
    if (markup) {
        const animated = markup[1] === "a"
        const name = markup[2]!
        const id = markup[3]!
        return { key: `${name}:${id}`, wire: { name, id, animated } }
    }
    const colon = customColonPattern.exec(trimmed)
    if (colon) {
        const name = colon[1]!
        const id = colon[2]!
        return { key: `${name}:${id}`, wire: { name, id } }
    }
    const normalized = normalizeText(raw)
    if (
        normalized.length === 0 ||
        normalized.length > 64 ||
        !normalized.isWellFormed() ||
        // oxlint-disable-next-line no-control-regex -- rejects control characters and spaces in emoji names
        /[\x00-\x20\x7f]/.test(normalized) ||
        /[%/:<>"']/.test(normalized)
    )
        return undefined
    return { key: normalized, wire: { name: normalized } }
}

/** Decode a URL-encoded path or header segment without throwing on malformed escapes */
function safeDecodeUriSegment(segment: string): string {
    try {
        return decodeURIComponent(segment)
    } catch {
        // allow-silent: A malformed percent-encoding stays as the literal text
        return segment
    }
}

/** Read and decode the X-Audit-Log-Reason header from a test request, if present */
function readAuditReason(request: TestRequest): string | undefined {
    const raw = request.headers["x-audit-log-reason"]
    if (typeof raw !== "string" || raw.length === 0) return undefined
    return safeDecodeUriSegment(raw)
}

/** Normalize an incoming reaction key (markup, name:id or Unicode) into the map's canonical form */
function canonicalReactionKey(raw: string): string {
    return parseTestReactionEmoji(raw)?.key ?? raw
}

/** Raw REST calls can send decimal color strings. Convert these before storing any message or returning a reply.
 * Undefined signals an invalid embed list or color
 */
export function echoedEmbeds(input: unknown): readonly unknown[] | undefined {
    if (input === undefined) return []
    if (!Array.isArray(input)) return undefined
    const withDefaults = (value: unknown, defaults: object) =>
        typeof value === "object" && value !== null ? { ...defaults, ...value } : value
    const embeds = []
    for (const embed of input) {
        if (!isPlainObject(embed)) return undefined
        const { image, thumbnail, fields, color, ...rest } = embed
        // Fluxer stores an omitted or null custom color as zero (fluxer_api/src/api/infrastructure/EmbedService.ts:302)
        const parsed = color == null ? 0 : parseEmbedColor(color)
        if (parsed === undefined) return undefined
        embeds.push({
            type: "rich",
            ...rest,
            color: parsed,
            ...(image === undefined ? {} : { image: withDefaults(image, { flags: 0 }) }),
            ...(thumbnail === undefined ? {} : { thumbnail: withDefaults(thumbnail, { flags: 0 }) }),
            ...(Array.isArray(fields) ? { fields: fields.map((field) => withDefaults(field, { inline: false })) } : {}),
        })
    }
    return embeds
}

function compareSnowflakes(left: string, right: string): number {
    if (decimalIdPattern.test(left) && decimalIdPattern.test(right)) {
        const a = BigInt(left)
        const b = BigInt(right)
        return a < b ? -1 : a > b ? 1 : 0
    }
    return left < right ? -1 : left > right ? 1 : 0
}

function parseLimit(raw: string | undefined, fallback: number, max: number): number {
    if (raw === undefined) return fallback
    const parsed = Number.parseInt(raw, 10)
    return Number.isInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : fallback
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isFixtures(value: unknown): value is Fixtures {
    return (
        typeof value === "object" &&
        value !== null &&
        typeof (value as { nextId?: unknown }).nextId === "function" &&
        typeof (value as { ids?: unknown }).ids === "object" &&
        (value as { ids?: unknown }).ids !== null
    )
}

function validateCapabilities(value: unknown): TestWorldCapabilitiesOptions | undefined {
    if (value === undefined) return undefined
    if (!isPlainObject(value) || typeof value.permissions !== "bigint" || value.permissions < 0n)
        throw new TypeError("Test world enforceCapabilities.permissions must be a nonnegative bigint")
    if (value.mode !== undefined && value.mode !== "reject" && value.mode !== "record")
        throw new TypeError('Test world enforceCapabilities.mode must be "reject" or "record"')
    return Object.freeze({
        permissions: value.permissions,
        ...(value.mode === undefined ? {} : { mode: value.mode }),
    })
}

interface InternalGuildState {
    guild: WireGuild
    readonly initialBotMember: WireMember
    readonly channel: WireChannel
    readonly roles: Map<string, WireRole>
    readonly channels: Map<string, WireChannel>
    readonly threads: Map<string, WireThread>
    readonly members: Map<string, WireMember>
    readonly bans: Map<string, TestWorldBan>
    readonly auditLogs: WireAuditLogEntry[]
    readonly publicView: TestWorldGuild
}

interface WorldState {
    readonly fixtures: Fixtures
    readonly botUser: WireUser
    readonly application: TestWorldApplication
    readonly guilds: Map<string, WireGuild>
    readonly guildStates: Map<string, InternalGuildState>
    readonly primaryGuild: InternalGuildState
    readonly dmChannels: Map<string, WireDmChannel>
    readonly users: Map<string, WireUser>
    readonly messages: Map<string, WireMessage>
    readonly pinsStore: Map<string, Map<string, string>>
    readonly reactionStore: Map<string, Map<string, Set<string>>>
    readonly pollVotes: Map<string, PollVotes>
    readonly capabilityViolations: TestWorldCapabilityViolation[]
    readonly defaultEnforcePermissions: boolean
    readonly defaultEnforceCapabilities: TestWorldCapabilitiesOptions | undefined
    readonly defaultSyncGateway: boolean
    readonly now: () => number
    /** World mutations go to the most recently attached gateway that is still open */
    readonly emitters: Array<{ readonly emit: NonNullable<TestWorldInstallOptions["emit"]> }>
    pinSequence: number
    readonly recordReaction: (messageId: string, emoji: string, userId: string, action: "add" | "remove") => boolean
    readonly clearReactions: (messageId: string, emoji?: string) => void
    readonly reactions: (messageId: string) => readonly TestWorldReactionState[]
}

function currentBotMember(state: WorldState, guildState: InternalGuildState): WireMember {
    return guildState.members.get(state.botUser.id) ?? guildState.initialBotMember
}

/** Resolve current membership for access checks. The initial fixture must not restore a removed member's grants */
function memberPermissions(
    guildState: InternalGuildState,
    userId: string,
    channel?: WireChannel,
    thread?: WireThread,
): bigint {
    const member = guildState.members.get(userId)
    if (!member || guildState.bans.has(userId) || (thread && !channel)) return 0n
    return computeWorldMemberPermissions({
        guild: guildState.guild,
        member,
        roles: guildState.roles,
        channel,
        thread,
        parentChannel: channel,
    })
}

function buildGuildCreatePayload(state: WorldState, guildState: InternalGuildState): WireGuildCreate {
    const wireMembers = [...guildState.members.values()].map((entry) => {
        const { guild_id: _, ...member } = entry
        return member
    })
    return state.fixtures.guildCreate({
        id: guildState.guild.id,
        guild: { ...guildState.guild },
        roles: [...guildState.roles.values()],
        channels: [...guildState.channels.values()],
        threads: [...guildState.threads.values()],
        members: wireMembers,
        member_count: wireMembers.length,
    })
}

function normalizeWireOverwritesInput(raw: unknown, guildId: string): readonly WirePermissionOverwrite[] {
    if (!Array.isArray(raw)) throw new TypeError("Channel permission overwrites must be an array")
    return Object.freeze(
        raw.map((entry) =>
            normalizeChannelOverwrite(entry as WirePermissionOverwrite | TestWorldChannelOverwrite, guildId),
        ),
    )
}

function seedGuildOptions(
    target: {
        readonly fixtures: Fixtures
        readonly guild: WireGuild
        readonly channel: WireChannel
        readonly roles: Map<string, WireRole>
        readonly channels: Map<string, WireChannel>
        readonly threads: Map<string, WireThread>
        readonly members: Map<string, WireMember>
        readonly users: Map<string, WireUser>
        readonly messages: Map<string, WireMessage>
        readonly bans: Map<string, TestWorldBan>
    },
    options: TestWorldGuildOptions,
): void {
    const { fixtures, guild, channel, roles, channels, threads, members, users, messages, bans } = target
    if (options.roles !== undefined) {
        if (!Array.isArray(options.roles)) throw new TypeError("Test world roles must be an array")
        for (const override of options.roles) {
            const role = fixtures.role({ ...override })
            roles.set(role.id, role)
        }
    }
    if (options.channels !== undefined) {
        if (!Array.isArray(options.channels)) throw new TypeError("Test world channels must be an array")
        for (const override of options.channels) {
            const id = typeof override.id === "string" ? override.id : fixtures.nextId()
            const rawOverwrites = override.permission_overwrites
            const normalizedOverwrites =
                rawOverwrites === undefined ? undefined : normalizeWireOverwritesInput(rawOverwrites, guild.id)
            const seeded = fixtures.channel({
                guild_id: guild.id,
                ...override,
                id,
                ...(normalizedOverwrites === undefined ? {} : { permission_overwrites: normalizedOverwrites }),
            })
            channels.set(seeded.id, seeded)
        }
    }
    if (options.threads !== undefined) {
        if (!Array.isArray(options.threads)) throw new TypeError("Test world threads must be an array")
        for (const override of options.threads) {
            const seeded = fixtures.thread({ guild_id: guild.id, parent_id: channel.id, ...override })
            threads.set(seeded.id, seeded)
        }
    }
    if (options.members !== undefined) {
        if (!Array.isArray(options.members)) throw new TypeError("Test world members must be an array")
        for (const override of options.members) {
            const user = override.user ?? fixtures.user({ id: fixtures.nextId() })
            const member = fixtures.member({ guild_id: guild.id, ...override, user })
            users.set(member.user.id, member.user)
            members.set(member.user.id, member)
        }
    }
    if (options.messages !== undefined) {
        if (!Array.isArray(options.messages)) throw new TypeError("Test world messages must be an array")
        for (const override of options.messages) {
            const message = fixtures.message({ channel_id: channel.id, guild_id: guild.id, ...override })
            messages.set(message.id, message)
            if (!users.has(message.author.id)) users.set(message.author.id, message.author)
        }
    }
    if (options.bans !== undefined) {
        if (!Array.isArray(options.bans)) throw new TypeError("Test world bans must be an array")
        for (const ban of options.bans) {
            bans.set(ban.user.id, Object.freeze({ ...ban }))
            if (!users.has(ban.user.id)) users.set(ban.user.id, ban.user)
        }
    }
}

function createGuildState(
    context: {
        readonly fixtures: Fixtures
        readonly botUser: WireUser
        readonly ownerUser: WireUser
        readonly modUser: WireUser
        readonly memberUser: WireUser
        readonly users: Map<string, WireUser>
        readonly messages: Map<string, WireMessage>
        readonly usePrimaryIds: boolean
    },
    options: TestWorldGuildOptions,
    stateAccessor: () => WorldState,
): {
    readonly guildState: InternalGuildState
    readonly modRoleId: string
    readonly botRoleId: string
    readonly ownerMember: WireMember
    readonly modMember: WireMember
    readonly memberMember: WireMember
} {
    const { fixtures, botUser, ownerUser, modUser, memberUser, users, messages, usePrimaryIds } = context
    const modRoleId = fixtures.nextId()
    const botRoleId = fixtures.nextId()

    const botPermissions = parseWorldPermissionBits(options.botPermissions, defaultBotPermissions)
    const botPosition = options.botPosition ?? 3
    if (!Number.isInteger(botPosition) || botPosition < 0)
        throw new TypeError("Test world botPosition must be a nonnegative integer")

    const defaultGuildId = usePrimaryIds ? fixtures.ids.guild : fixtures.nextId()
    const defaultChannelId = usePrimaryIds ? fixtures.ids.channel : fixtures.nextId()

    const guild = fixtures.guild({
        self_assignable_role_sections: [],
        id: defaultGuildId,
        owner_id: ownerUser.id,
        system_channel_id: defaultChannelId,
        ...(options.guild === undefined ? {} : { ...options.guild }),
    })

    const everyoneRole = fixtures.role({
        id: guild.id,
        name: "@everyone",
        position: 0,
        permissions: defaultBasePermissions.toString(),
    })
    const modRole = fixtures.role({
        id: modRoleId,
        name: "Moderator",
        position: 2,
        permissions: defaultModPermissions.toString(),
    })
    const botRole = fixtures.role({
        id: botRoleId,
        name: "Bot",
        position: botPosition,
        permissions: botPermissions.toString(),
        ...(botPermissions !== 0n && guild.features.includes("SELF_ASSIGNABLE_ROLES")
            ? { managed: true, tags: Object.freeze({ bot_id: botUser.id }) }
            : {}),
    })

    const ownerMember = fixtures.member({ guild_id: guild.id, user: ownerUser, roles: [] })
    const modMember = fixtures.member({ guild_id: guild.id, user: modUser, roles: [modRoleId] })
    const memberMember = fixtures.member({ guild_id: guild.id, user: memberUser, roles: [] })
    const botMember = fixtures.member({ guild_id: guild.id, user: botUser, roles: [botRoleId] })

    const defaultOverwrites =
        options.overwrites === undefined ? [] : normalizeWireOverwritesInput(options.overwrites, guild.id)
    const channel = fixtures.channel({
        id: defaultChannelId,
        guild_id: guild.id,
        permission_overwrites: defaultOverwrites,
    })

    const roles = new Map<string, WireRole>([
        [everyoneRole.id, everyoneRole],
        [modRole.id, modRole],
        [botRole.id, botRole],
    ])
    const channels = new Map<string, WireChannel>([[channel.id, channel]])
    const threads = new Map<string, WireThread>()
    const members = new Map<string, WireMember>([
        [ownerUser.id, ownerMember],
        [modUser.id, modMember],
        [memberUser.id, memberMember],
        [botUser.id, botMember],
    ])
    const bans = new Map<string, TestWorldBan>()
    const auditLogs: WireAuditLogEntry[] = []

    seedGuildOptions({ fixtures, guild, channel, roles, channels, threads, members, users, messages, bans }, options)

    const guildState: InternalGuildState = {
        guild,
        initialBotMember: botMember,
        channel,
        roles,
        channels,
        threads,
        members,
        bans,
        auditLogs,
        publicView: null as unknown as TestWorldGuild,
    }
    const publicView: TestWorldGuild = Object.freeze({
        get guild() {
            return stateAccessor().guilds.get(guildState.guild.id) ?? guildState.guild
        },
        get botMember() {
            return currentBotMember(stateAccessor(), guildState)
        },
        get channel() {
            return guildState.channels.get(channel.id) ?? channel
        },
        roles,
        channels,
        threads,
        members,
        bans,
        auditLogs,
        guildCreate: () => buildGuildCreatePayload(stateAccessor(), guildState),
    })
    ;(guildState as { publicView: TestWorldGuild }).publicView = publicView
    return { guildState, modRoleId, botRoleId, ownerMember, modMember, memberMember }
}

function findChannelLocation(
    state: WorldState,
    channelId: string,
):
    | {
          readonly kind: "channel"
          readonly guildState: InternalGuildState
          readonly channel: WireChannel
          readonly thread: undefined
      }
    | {
          readonly kind: "thread"
          readonly guildState: InternalGuildState
          readonly channel: WireChannel | undefined
          readonly thread: WireThread
      }
    | {
          readonly kind: "dm"
          readonly dm: WireDmChannel
      }
    | undefined {
    for (const guildState of state.guildStates.values()) {
        const channel = guildState.channels.get(channelId)
        if (channel !== undefined) return { kind: "channel", guildState, channel, thread: undefined }
        const thread = guildState.threads.get(channelId)
        if (thread !== undefined)
            return {
                kind: "thread",
                guildState,
                channel: guildState.channels.get(thread.parent_id),
                thread,
            }
    }
    const dm = state.dmChannels.get(channelId)
    if (dm !== undefined) return { kind: "dm", dm }
    return undefined
}

function queryChannelMessages(state: WorldState, request: TestRequest, channelId: string): readonly WireMessage[] {
    const limit = parseLimit(request.query.limit, 50, 100)
    const around = request.query.around
    const before = around === undefined ? request.query.before : undefined
    const after = around === undefined ? request.query.after : undefined
    const matching = [...state.messages.values()].filter((message) => {
        if (message.channel_id !== channelId) return false
        if (before !== undefined && compareSnowflakes(message.id, before) >= 0) return false
        if (after !== undefined && compareSnowflakes(message.id, after) <= 0) return false
        return true
    })
    if (around !== undefined) {
        const newer = matching
            .filter((message) => compareSnowflakes(message.id, around) > 0)
            .sort((left, right) => compareSnowflakes(left.id, right.id))
        const olderOrEqual = matching
            .filter((message) => compareSnowflakes(message.id, around) <= 0)
            .sort((left, right) => compareSnowflakes(right.id, left.id))
        const halfAfter = Math.floor(limit / 2)
        const halfBefore = limit - halfAfter
        let takeNewer = Math.min(newer.length, halfAfter)
        let takeOlder = Math.min(olderOrEqual.length, halfBefore)
        const remaining = limit - takeNewer - takeOlder
        if (remaining > 0) {
            if (takeNewer < newer.length) takeNewer = Math.min(newer.length, takeNewer + remaining)
            else if (takeOlder < olderOrEqual.length) takeOlder = Math.min(olderOrEqual.length, takeOlder + remaining)
        }
        return [...newer.slice(0, takeNewer).reverse(), ...olderOrEqual.slice(0, takeOlder)]
    }
    if (after !== undefined && before === undefined) {
        matching.sort((left, right) => compareSnowflakes(left.id, right.id))
        return matching.slice(0, limit).reverse()
    }
    matching.sort((left, right) => compareSnowflakes(right.id, left.id))
    return matching.slice(0, limit)
}

function queryUsers(state: WorldState, request: TestRequest, users: Set<string> | undefined) {
    const limit = parseLimit(request.query.limit, 25, 100)
    const after = request.query.after
    const ids = users ? [...users].sort(compareSnowflakes) : []
    const filtered = after === undefined ? ids : ids.filter((id) => compareSnowflakes(id, after) > 0)
    const pageIds = filtered.slice(0, limit)
    const items = pageIds.map((id) => state.users.get(id) ?? state.fixtures.user({ id, username: `user-${id}` }))
    const hasMore = filtered.length > limit
    return {
        items,
        has_more: hasMore,
        next_after: hasMore ? pageIds.at(-1)! : null,
    }
}

function queryGuildMembers(guildState: InternalGuildState, request: TestRequest): readonly WireMember[] {
    const limit = parseLimit(request.query.limit, 100, 1000)
    const after = request.query.after
    const sorted = [...guildState.members.values()].sort((left, right) =>
        compareSnowflakes(left.user.id, right.user.id),
    )
    const filtered =
        after === undefined ? sorted : sorted.filter((member) => compareSnowflakes(member.user.id, after) > 0)
    return filtered.slice(0, limit)
}

function queryChannelPins(
    state: WorldState,
    request: TestRequest,
    channelId: string,
): {
    readonly items: readonly { readonly message: WireMessage; readonly pinned_at: string }[]
    readonly has_more: boolean
} {
    const limit = parseLimit(request.query.limit, 50, 50)
    const before = request.query.before
    const pinMap = state.pinsStore.get(channelId)
    if (!pinMap || pinMap.size === 0) return { items: [], has_more: false }
    const entries: { readonly message: WireMessage; readonly pinned_at: string }[] = []
    for (const [messageId, pinnedAt] of pinMap) {
        const message = state.messages.get(messageId)
        if (!message || message.channel_id !== channelId) continue
        if (before !== undefined && Date.parse(pinnedAt) >= Date.parse(before)) continue
        entries.push({
            message: message.pinned ? message : Object.freeze({ ...message, pinned: true }),
            pinned_at: pinnedAt,
        })
    }
    entries.sort((left, right) => Date.parse(right.pinned_at) - Date.parse(left.pinned_at))
    const page = entries.slice(0, limit)
    return { items: page, has_more: entries.length > limit }
}

function queryAuditLogs(state: WorldState, guildState: InternalGuildState, request: TestRequest) {
    const limit = parseLimit(request.query.limit, 50, 100)
    const before = request.query.before
    const after = before === undefined ? request.query.after : undefined
    const userId = request.query.user_id
    const actionTypeRaw = request.query.action_type
    const actionType = actionTypeRaw === undefined ? undefined : Number.parseInt(actionTypeRaw, 10)
    const matching = guildState.auditLogs.filter((entry) => {
        if (userId !== undefined && entry.user_id !== userId) return false
        if (actionType !== undefined && Number.isInteger(actionType) && entry.action_type !== actionType) return false
        if (before !== undefined && compareSnowflakes(entry.id, before) >= 0) return false
        if (after !== undefined && compareSnowflakes(entry.id, after) <= 0) return false
        return true
    })
    let pageEntries: WireAuditLogEntry[]
    if (after !== undefined) {
        matching.sort((left, right) => compareSnowflakes(left.id, right.id))
        pageEntries = matching.slice(0, limit).reverse()
    } else {
        matching.sort((left, right) => compareSnowflakes(right.id, left.id))
        pageEntries = matching.slice(0, limit)
    }
    const userIds = new Set<string>()
    const threadIds = new Set<string>()
    for (const entry of pageEntries) {
        if (typeof entry.user_id === "string") userIds.add(entry.user_id)
        if (typeof entry.target_id === "string") {
            if (state.users.has(entry.target_id)) userIds.add(entry.target_id)
            if (guildState.threads.has(entry.target_id)) threadIds.add(entry.target_id)
        }
    }
    const users = [...userIds].map((id) => state.users.get(id)).filter((u): u is WireUser => u !== undefined)
    const threads = [...threadIds]
        .map((id) => guildState.threads.get(id))
        .filter((t): t is WireThread => t !== undefined)
    return { audit_log_entries: pageEntries, users, webhooks: [], threads }
}

type WorldPoll = NonNullable<WireMessage["poll"]>

interface PollVotes {
    // A seeded tally may include voters whose identities were never supplied to the world
    readonly initial: WorldPoll["results"]
    readonly voters: Map<number, Set<string>>
}

function pollClosed(poll: WorldPoll): boolean {
    return poll.results?.is_finalized === true || Date.parse(poll.expiry) <= fixtureEpochMs
}

/** Verify the voter before updating results. Direct message dispatches omit the community ID */
function checkVoter(
    state: WorldState,
    actor: TestPersona,
    location: ReturnType<typeof findChannelLocation>,
): string | undefined {
    const userId = actor.user.id
    if (location?.kind === "dm") {
        if (!location.dm.recipients.some((recipient) => recipient.id === userId))
            throw new TypeError("Only a recipient can vote in this direct message")
        return undefined
    }
    const member = location?.guildState.members.get(userId)
    if (!location || !actor.guildId || !member || member.user.bot || location.guildState.bans.has(userId))
        throw new TypeError("Only a community member can vote in this poll")
    const bits = memberPermissions(location.guildState, userId, location.channel, location.thread)
    const until = member.communication_disabled_until
    if (
        !hasAllPermissions(bits, Permissions.ViewChannel | Permissions.ReadMessageHistory) ||
        (until && Date.parse(until) > state.now())
    )
        throw new TypeError("This persona cannot vote in this channel")
    return location.guildState.guild.id
}

function pollResults(
    state: WorldState,
    id: string,
    poll: WorldPoll,
    finalized: boolean,
): NonNullable<WorldPoll["results"]> {
    const votes = state.pollVotes.get(id)
    const initial = votes ? votes.initial : poll.results
    const counts = []
    let total = initial?.total_votes ?? 0
    for (const { answer_id } of poll.answers) {
        const added = votes?.voters.get(answer_id)?.size ?? 0
        total += added
        const count = added + (initial?.answer_counts?.find((entry) => entry.id === answer_id)?.count ?? 0)
        if (count) counts.push(Object.freeze({ id: answer_id, count }))
    }
    const visible = (finalized || poll.results_visibility === 0) && (!initial?.total_votes || initial.answer_counts)
    return Object.freeze({
        is_finalized: finalized,
        total_votes: total,
        ...(visible ? { answer_counts: Object.freeze(counts) } : {}),
    })
}

function replaceVotes(
    state: WorldState,
    message: WireMessage,
    poll: WorldPoll,
    guildId: string | undefined,
    userId: string,
    choices: readonly number[],
    emit: TestWorldInstallOptions["emit"],
): readonly TestReplayEvent[] {
    const votes = state.pollVotes.get(message.id) ?? { initial: poll.results, voters: new Map<number, Set<string>>() }
    const { voters } = votes
    const events: { type: string; payload: unknown }[] = []
    const change = (type: string, id: number) => {
        const payload = Object.freeze({
            channel_id: message.channel_id,
            message_id: message.id,
            ...(guildId ? { guild_id: guildId } : {}),
            ...(poll.results_visibility === 0 ? { answer_id: id } : {}),
            ...(poll.results_visibility === 0 && !poll.anonymous_voting ? { user_id: userId } : {}),
        })
        events.push(Object.freeze({ type, payload }))
    }
    for (const [id, users] of voters) {
        if (!choices.includes(id) && users.delete(userId)) change("MESSAGE_POLL_VOTE_REMOVE", id)
    }
    for (const id of choices) {
        const users = voters.get(id) ?? new Set<string>()
        if (users.has(userId)) continue
        voters.set(id, users.add(userId))
        change("MESSAGE_POLL_VOTE_ADD", id)
    }
    if (events.length) {
        state.pollVotes.set(message.id, votes)
        const results = pollResults(state, message.id, poll, false)
        state.messages.set(message.id, Object.freeze({ ...message, poll: Object.freeze({ ...poll, results }) }))
        for (const event of events) emit?.(event.type, event.payload)
    }
    return Object.freeze(events)
}

function deleteWorldMessage(state: WorldState, id: string) {
    state.messages.delete(id)
    state.clearReactions(id)
    state.pollVotes.delete(id)
}

function worldPoll(body: Record<string, unknown>, canInspect: boolean): WireMessage["poll"] {
    if (!isPlainObject(body.poll) || !Array.isArray(body.poll.answers) || !isPlainObject(body.poll.question))
        return undefined
    const input = body.poll as NonNullable<RestRoutes["POST /channels/{channel_id}/messages"]["input"]["body"]["poll"]>
    const anonymous = input.anonymous_voting ?? false
    const visibility = input.results_visibility ?? (anonymous ? 2 : 0)
    const duration = input.duration ?? 24
    if (!Number.isInteger(duration) || duration < 1 || duration > 768) return undefined
    const answers = input.answers.map(({ poll_media: { text, emoji } }, index) =>
        Object.freeze({
            answer_id: index + 1,
            poll_media: Object.freeze({
                text: normalizeText(text),
                ...(emoji?.name || emoji?.id != null
                    ? {
                          emoji: Object.freeze({
                              id: emoji.id == null ? null : String(emoji.id),
                              name: emoji.name ?? "custom",
                          }),
                      }
                    : {}),
            }),
        }),
    )
    return Object.freeze({
        question: Object.freeze({ text: normalizeText(input.question.text) }),
        answers: Object.freeze(answers),
        expiry: new Date(fixtureEpochMs + duration * 3600000).toISOString(),
        allow_multiselect: input.allow_multiselect ?? false,
        anonymous_voting: anonymous,
        moderators_see_votes: anonymous && canInspect,
        results_visibility: visibility,
        layout_type: 1,
        results: Object.freeze({
            total_votes: 0,
            is_finalized: false,
            ...(visibility === 0 ? { answer_counts: Object.freeze([]) } : {}),
        }),
    })
}

function buildWorldMessage(
    state: WorldState,
    input: {
        readonly channelId: string
        readonly messageId: string
        readonly body: Record<string, unknown>
        readonly edit: boolean
        readonly previous?: WireMessage | undefined
    },
): WireMessage | undefined {
    const { channelId, messageId, body, edit, previous } = input
    const content =
        body.content === null
            ? ""
            : typeof body.content === "string"
              ? normalizeText(body.content)
              : typeof previous?.content === "string"
                ? previous.content
                : ""
    const embeds = body.embeds === undefined && previous ? previous.embeds : echoedEmbeds(body.embeds)
    if (embeds === undefined) return undefined
    const flags = typeof body.flags === "number" ? body.flags : (previous?.flags ?? 0)
    const tts = typeof body.tts === "boolean" ? body.tts : (previous?.tts ?? false)
    const { guild_id: _, ...message } = state.fixtures.message({
        id: messageId,
        channel_id: channelId,
        author: state.botUser,
        content,
        embeds,
        flags,
        tts,
        pinned: previous?.pinned ?? false,
        edited_timestamp: edit ? fixtureTimestamp : null,
    })
    return Object.freeze(message)
}

function recordAudit(
    state: WorldState,
    guildState: InternalGuildState,
    request: TestRequest,
    entry: {
        readonly actionType: number
        readonly targetId?: string | null
        readonly reason?: string
        readonly options?: Readonly<Record<string, unknown>>
        readonly changes?: readonly WireAuditLogChange[]
    },
): WireAuditLogEntry {
    const reason = entry.reason ?? readAuditReason(request)
    const record: WireAuditLogEntry = Object.freeze({
        id: state.fixtures.nextId(),
        action_type: entry.actionType,
        user_id: state.botUser.id,
        ...(entry.targetId === undefined ? {} : { target_id: entry.targetId }),
        ...(reason === undefined ? {} : { reason }),
        ...(entry.options === undefined ? {} : { options: Object.freeze({ ...entry.options }) }),
        ...(entry.changes === undefined || entry.changes.length === 0
            ? {}
            : { changes: Object.freeze(entry.changes.map((c) => Object.freeze({ ...c }))) }),
    })
    guildState.auditLogs.push(record)
    return record
}

interface RouteContext {
    readonly state: WorldState
    readonly enforcePermissions: boolean
    readonly enforceCapabilities: TestWorldCapabilitiesOptions | undefined
    readonly syncGateway: boolean
    readonly emit: ((type: string, payload: unknown) => void) | undefined
    readonly answer: (
        request: TestRequest,
        status: number,
        body?: unknown,
        extras?: Omit<TestWorldHandledEvent, "request" | "status" | "body">,
    ) => TestResponse
    readonly notFound: (request: TestRequest, code: string, message: string) => TestResponse
    readonly forbidden: (request: TestRequest, capabilityViolation?: TestWorldCapabilityViolation) => TestResponse
    readonly guardWrite: (input: {
        readonly request: TestRequest
        readonly guildState: InternalGuildState
        readonly channel?: WireChannel | undefined
        readonly thread?: WireThread | undefined
        readonly requiredBits: bigint
        readonly checkExtra?: (effectivePermissions: bigint) => boolean
    }) =>
        | { readonly denied: true; readonly response: TestResponse }
        | { readonly denied: false; readonly violation: TestWorldCapabilityViolation | undefined }
    readonly guardRead: (input: {
        readonly request: TestRequest
        readonly guildState: InternalGuildState
        readonly requiredBits: bigint
    }) => TestResponse | undefined
    readonly dispatch: (type: string, payload: unknown) => void
    readonly add: (matcher: string, handler: (request: TestRequest) => TestResponse) => void
}

/** Both offline transports create a fresh group each time, even for an empty list */
export function groupDmResponse(
    body: Record<string, unknown>,
    fixtures: Fixtures,
    ownerId: string,
    resolveUser: (id: string) => WireUser | undefined,
): WireDmChannel | { code: string } {
    const ids = groupRecipientIds(body.recipients)
    if (body.recipient_id !== undefined || !Array.isArray(ids) || ids.includes(ownerId))
        return { code: "INVALID_FORM_BODY" }
    const recipients = ids.map(resolveUser)
    if (!recipients.every((user) => user !== undefined)) return { code: "GROUP_DM_RECIPIENTS_NOT_ADDABLE" }
    return Object.freeze(fixtures.dmChannel({ type: 3, owner_id: ownerId, recipients: Object.freeze(recipients) }))
}

function installReadAndDmRoutes(ctx: RouteContext): void {
    const { state, answer, notFound, guardRead, add } = ctx

    add("GET /guilds/:guildId", (request) => {
        const [, , guildId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        return guildState ? answer(request, 200, guildState.guild) : notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
    })
    add("GET /guilds/:guildId/roles", (request) => {
        const [, , guildId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        return guildState
            ? answer(request, 200, [...guildState.roles.values()])
            : notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
    })
    add("GET /guilds/:guildId/roles/member-counts", (request) => {
        const [, , guildId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const denied = guardRead({ request, guildState, requiredBits: Permissions.ManageRoles })
        if (denied) return denied
        // Model the latest gateway snapshot without the hosted service's 30-second count cache.
        const counts: Record<string, number> = {}
        for (const id of guildState.roles.keys()) if (id !== guildId) counts[id] = 0
        for (const member of guildState.members.values()) {
            for (const id of member.roles) if (Object.hasOwn(counts, id)) counts[id] = counts[id]! + 1
        }
        return answer(request, 200, counts)
    })
    add("GET /guilds/:guildId/channels", (request) => {
        const [, , guildId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        return guildState
            ? answer(request, 200, [...guildState.channels.values()])
            : notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
    })
    add("GET /guilds/:guildId/members", (request) => {
        const [, , guildId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        return guildState
            ? answer(request, 200, queryGuildMembers(guildState, request))
            : notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
    })
    add("GET /guilds/:guildId/members/:userId", (request) => {
        const [, , guildId, , userId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const member =
            userId === "@me" ? currentBotMember(state, guildState) : userId ? guildState.members.get(userId) : undefined
        return member ? answer(request, 200, member) : notFound(request, "UNKNOWN_MEMBER", "Unknown Member")
    })
    add("GET /guilds/:guildId/bans", (request) => {
        const [, , guildId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const denied = guardRead({ request, guildState, requiredBits: Permissions.BanMembers })
        if (denied) return denied
        return answer(request, 200, [...guildState.bans.values()])
    })
    add("GET /guilds/:guildId/bans/:userId", (request) => {
        const [, , guildId, , userId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const denied = guardRead({ request, guildState, requiredBits: Permissions.BanMembers })
        if (denied) return denied
        const ban = userId ? guildState.bans.get(userId) : undefined
        return ban ? answer(request, 200, ban) : notFound(request, "UNKNOWN_BAN", "Unknown Ban")
    })
    add("GET /guilds/:guildId/threads/active", (request) => {
        const [, , guildId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const active = [...guildState.threads.values()].filter((thread) => !thread.thread_metadata.archived)
        const members = active
            .filter((thread) => thread.member !== undefined)
            .map((thread) => ({
                id: thread.id,
                user_id: state.botUser.id,
                join_timestamp: thread.member!.join_timestamp,
                flags: thread.member!.flags,
            }))
        return answer(request, 200, { threads: active, members })
    })
    add("GET /guilds/:guildId/audit-logs", (request) => {
        const [, , guildId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const denied = guardRead({ request, guildState, requiredBits: Permissions.ViewAuditLog })
        if (denied) return denied
        return answer(request, 200, queryAuditLogs(state, guildState, request))
    })
    add("GET /channels/:channelId", (request) => {
        const [, , channelId] = request.path.split("/")
        const loc = channelId ? findChannelLocation(state, channelId) : undefined
        if (!loc) return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        const resource = loc.kind === "dm" ? loc.dm : loc.kind === "thread" ? loc.thread : loc.channel
        return answer(request, 200, resource)
    })
    add("GET /users/:userId", (request) => {
        const [, , userId] = request.path.split("/")
        const user = userId === "@me" ? state.botUser : userId ? state.users.get(userId) : undefined
        return user ? answer(request, 200, user) : notFound(request, "UNKNOWN_USER", "Unknown User")
    })
    add("GET /users/@me/channels", (request) => answer(request, 200, [...state.dmChannels.values()]))
    add("POST /users/@me/channels", (request) => {
        const body = isPlainObject(request.body) ? request.body : {}
        if (body.recipients !== undefined) {
            const group = groupDmResponse(body, state.fixtures, state.botUser.id, (id) => {
                for (const guild of state.guildStates.values()) {
                    if (guild.members.has(id) && guild.members.has(state.botUser.id)) return state.users.get(id)
                }
                return undefined
            })
            if ("code" in group) return answer(request, 400, group)
            state.dmChannels.set(group.id, group)
            ctx.dispatch("CHANNEL_CREATE", group)
            return answer(request, 200, group)
        }
        const recipientId = typeof body.recipient_id === "string" ? body.recipient_id : undefined
        if (!recipientId) return notFound(request, "UNKNOWN_USER", "Unknown User")
        for (const existing of state.dmChannels.values())
            if (existing.type === 1 && existing.recipients.some((recipient) => recipient.id === recipientId))
                return answer(request, 200, existing)
        const recipient = state.users.get(recipientId)
        if (!recipient) return notFound(request, "UNKNOWN_USER", "Unknown User")
        const created: TestWorldDmChannel = Object.freeze({
            id: state.fixtures.nextId(),
            type: 1,
            recipients: Object.freeze([recipient]),
            name: null,
            icon: null,
            owner_id: null,
            last_message_id: null,
        })
        state.dmChannels.set(created.id, created)
        return answer(request, 200, created)
    })
    add("GET /users/@me/guilds", (request) => {
        const after = request.query.after
        // Fluxer uses after and ignores before when both cursors are sent
        const before = after === undefined ? request.query.before : undefined
        const limit = parseLimit(request.query.limit, 200, 200)
        const filtered = [...state.guildStates.values()]
            .sort((left, right) => compareSnowflakes(left.guild.id, right.guild.id))
            .filter(
                (entry) =>
                    (after === undefined || compareSnowflakes(entry.guild.id, after) > 0) &&
                    (before === undefined || compareSnowflakes(entry.guild.id, before) < 0),
            )
        // Fluxer takes the first matching IDs in ascending order for either cursor
        const all = filtered.slice(0, limit).map((entry) => {
            const perms = computeWorldMemberPermissions({
                guild: entry.guild,
                member: currentBotMember(state, entry),
                roles: entry.roles,
            })
            return { ...entry.guild, permissions: perms.toString(), threads_active: true }
        })
        return answer(request, 200, all)
    })
    add("GET /oauth2/applications/@me", (request) => answer(request, 200, state.application))
    add("POST /channels/:channelId/typing", (request) => answer(request, 204))
}

type WorldSectionInput = RestRoutes["PUT /guilds/{guild_id}/self-assignable-roles"]["input"]["body"]["sections"]

const wireRoleId = (id: unknown) => inputId(typeof id === "number" ? id.toString() : id)

// Raw REST requests can bypass the SDK's section encoder. Fluxer trims text and accepts integer IDs on the wire
function parseWorldSections(value: unknown): WorldSectionInput | undefined {
    if (!Array.isArray(value) || value.length > 10) return undefined
    const sections: WorldSectionInput[number][] = []
    for (const section of value) {
        if (!isPlainObject(section) || !Array.isArray(section.roles) || !integerInRange(section.roles.length, 1, 25))
            return undefined
        const id = wireRoleId(section.id)
        if (section.id !== undefined && !id) return undefined
        const { content = "", max_roles = null, required_role_ids = [] } = section
        if (typeof content !== "string" || normalizeText(content).length > 1000) return undefined
        if (max_roles !== null && !integerInRange(max_roles, 1, 25)) return undefined
        if (!Array.isArray(required_role_ids) || required_role_ids.length > 25) return undefined
        const required = required_role_ids.map(wireRoleId)
        if (!required.every((roleId) => roleId !== undefined)) return undefined
        const roles = []
        for (const role of section.roles) {
            if (!isPlainObject(role)) return undefined
            const roleId = wireRoleId(role.id)
            const { description = "" } = role
            if (!roleId || typeof description !== "string" || normalizeText(description).length > 100) return undefined
            roles.push({ id: roleId, description: normalizeText(description) })
        }
        sections.push({
            ...(id ? { id } : {}),
            content: normalizeText(content),
            roles,
            max_roles,
            required_role_ids: required,
        })
    }
    return sections
}

// GuildSelfAssignableRoleService checks hierarchy for newly available choices, not elevated permissions.
// With any-of prerequisites, a new alternative opens the role to people who could not pick it before
function sectionErrors(ctx: RouteContext, guildState: InternalGuildState, sections: WorldSectionInput) {
    const { guild, roles } = guildState
    const saved = guild.self_assignable_role_sections ?? []
    const prior = new Map<string, readonly string[]>()
    for (const section of saved) for (const role of section.roles) prior.set(role.id, section.required_role_ids)
    const seen = new Set<string>()
    const choices: Array<{ path: string; code: string }> = []
    const requirements: typeof choices = []
    const hierarchy: typeof choices = []
    const actor = currentBotMember(ctx.state, guildState)
    sections.forEach((section, index) => {
        const base = `sections.${index}`
        const required = (section.required_role_ids ?? []).map(String)
        const stored = saved.find((s) => s.id === String(section.id))?.required_role_ids
        required.forEach((id, i) => {
            if (id === guild.id || (!roles.has(id) && !stored?.includes(id)))
                requirements.push({ path: `${base}.required_role_ids.${i}`, code: "INVALID_ROLE_ID" })
        })
        section.roles.forEach((choice, i) => {
            const id = String(choice.id)
            const role = roles.get(id)
            const path = `${base}.roles.${i}.id`
            if (!role || id === guild.id) choices.push({ path, code: "INVALID_ROLE_ID" })
            else if (role.managed) choices.push({ path, code: "SELF_ASSIGNABLE_ROLE_MANAGED" })
            else if (seen.has(id)) choices.push({ path, code: "DUPLICATE_SELF_ASSIGNABLE_ROLE" })
            else seen.add(id)
            if (!role || !ctx.enforcePermissions || actor.user.id === guild.owner_id) return
            const before = prior.get(id)
            const opens =
                !before ||
                (before.length > 0 && (!required.length || required.some((candidate) => !before.includes(candidate))))
            if (opens && !canManageWorldRole({ guild, actor, role, roles }))
                hierarchy.push({
                    path: before ? `${base}.required_role_ids` : path,
                    code: "SELF_ASSIGNABLE_ROLE_ABOVE_EDITOR",
                })
        })
    })
    // Fluxer returns the first 25 field errors, in this order
    return [...choices, ...requirements, ...hierarchy].slice(0, 25).map((error) => ({ ...error, message: error.code }))
}

function worldSections(state: WorldState, guild: WireGuild, sections: WorldSectionInput) {
    const reusable = new Set(guild.self_assignable_role_sections?.map((section) => section.id))
    return Object.freeze(
        sections.map((section) => {
            const id = String(section.id)
            return Object.freeze({
                id: reusable.delete(id) ? id : state.fixtures.nextId(),
                content: section.content ?? "",
                roles: Object.freeze(
                    section.roles.map((role) =>
                        Object.freeze({ id: String(role.id), description: role.description ?? "" }),
                    ),
                ),
                max_roles: section.max_roles ?? null,
                required_role_ids: Object.freeze([...new Set((section.required_role_ids ?? []).map(String))]),
            })
        }),
    )
}

function installRoleAndMemberRoutes(ctx: RouteContext): void {
    const { state, answer, notFound, guardWrite, dispatch, add } = ctx

    add("PUT /guilds/:guildId/self-assignable-roles", (request) => {
        const guildId = request.path.split("/")[2]
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const guard = guardWrite({
            request,
            guildState,
            requiredBits: Permissions.ManageGuild | Permissions.ManageRoles,
        })
        if (guard.denied) return guard.response
        if (!guildState.guild.features.includes("SELF_ASSIGNABLE_ROLES"))
            return answer(request, 403, { code: "SELF_ASSIGNABLE_ROLES_UNAVAILABLE" })
        const input = isPlainObject(request.body) && parseWorldSections(request.body.sections)
        if (!input) return answer(request, 400, { code: "INVALID_FORM_BODY" })
        const errors = sectionErrors(ctx, guildState, input)
        if (errors.length) return answer(request, 400, { code: "INVALID_FORM_BODY", errors })
        const sections = worldSections(state, guildState.guild, input)
        const guild = Object.freeze({ ...guildState.guild, self_assignable_role_sections: sections })
        guildState.guild = guild
        state.guilds.set(guild.id, guild)
        dispatch("GUILD_UPDATE", guild)
        return answer(request, 200, sections, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })

    // Role CRUD
    add("POST /guilds/:guildId/roles", (request) => {
        const [, , guildId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const body = isPlainObject(request.body) ? request.body : {}
        const requestedPerms =
            typeof body.permissions === "string" ? parseWorldPermissionBits(body.permissions, 0n) : 0n
        const guard = guardWrite({
            request,
            guildState,
            requiredBits: Permissions.ManageRoles,
            checkExtra: (effective) => requestedPerms === 0n || hasAllPermissions(effective, requestedPerms),
        })
        if (guard.denied) return guard.response
        const sourceIconRole =
            typeof body.icon_source_role_id === "string" ? guildState.roles.get(body.icon_source_role_id) : undefined
        const role = Object.freeze(
            state.fixtures.role({
                id: state.fixtures.nextId(),
                name: typeof body.name === "string" ? body.name : "new role",
                color: typeof body.color === "number" ? body.color : 0,
                position: 1,
                permissions: requestedPerms.toString(),
                hoist: body.hoist === true,
                mentionable: body.mentionable === true,
                icon: typeof body.icon === "string" && body.icon !== "" ? body.icon : (sourceIconRole?.icon ?? null),
                unicode_emoji:
                    typeof body.unicode_emoji === "string" && body.unicode_emoji !== "" ? body.unicode_emoji : null,
            }),
        )
        guildState.roles.set(role.id, role)
        recordAudit(state, guildState, request, {
            actionType: AuditLogActions.RoleCreate,
            targetId: role.id,
            changes: [
                { key: "name", new_value: role.name },
                { key: "permissions", new_value: role.permissions },
            ],
        })
        dispatch("GUILD_ROLE_CREATE", { guild_id: guildState.guild.id, role })
        return answer(request, 200, role, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })

    add("PATCH /guilds/:guildId/roles/:roleId", (request) => {
        const [, , guildId, , roleId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const existing = roleId ? guildState.roles.get(roleId) : undefined
        if (!existing) return notFound(request, "UNKNOWN_ROLE", "Unknown Role")
        const body = isPlainObject(request.body) ? request.body : {}
        const newPerms =
            typeof body.permissions === "string" ? parseWorldPermissionBits(body.permissions, 0n) : undefined
        const oldPerms = parseWorldPermissionBits(existing.permissions, 0n)
        const newlyGranted = newPerms === undefined ? 0n : newPerms & ~oldPerms
        const guard = guardWrite({
            request,
            guildState,
            requiredBits: Permissions.ManageRoles,
            checkExtra: (effective) => {
                if (
                    existing.id !== guildState.guild.id &&
                    !canManageWorldRole({
                        guild: guildState.guild,
                        actor: currentBotMember(state, guildState),
                        role: existing,
                        roles: guildState.roles,
                    })
                )
                    return false
                return newlyGranted === 0n || hasAllPermissions(effective, newlyGranted)
            },
        })
        if (guard.denied) return guard.response
        const updated: WireRole = Object.freeze({
            ...existing,
            ...(typeof body.name === "string" ? { name: body.name } : {}),
            ...(typeof body.color === "number" ? { color: body.color } : {}),
            ...(typeof body.position === "number" ? { position: body.position } : {}),
            ...(body.hoist_position !== undefined ? { hoist_position: body.hoist_position as number | null } : {}),
            ...(newPerms === undefined ? {} : { permissions: newPerms.toString() }),
            ...(typeof body.hoist === "boolean" ? { hoist: body.hoist } : {}),
            ...(typeof body.mentionable === "boolean" ? { mentionable: body.mentionable } : {}),
            ...(body.icon !== undefined ? { icon: body.icon === "" ? null : (body.icon as string | null) } : {}),
            ...(body.unicode_emoji !== undefined
                ? { unicode_emoji: body.unicode_emoji === "" ? null : (body.unicode_emoji as string | null) }
                : {}),
        })
        guildState.roles.set(updated.id, updated)
        const changes: WireAuditLogChange[] = []
        if (updated.name !== existing.name)
            changes.push({ key: "name", old_value: existing.name, new_value: updated.name })
        if (updated.color !== existing.color)
            changes.push({ key: "color", old_value: existing.color, new_value: updated.color })
        if (updated.permissions !== existing.permissions)
            changes.push({ key: "permissions", old_value: existing.permissions, new_value: updated.permissions })
        if (updated.hoist !== existing.hoist)
            changes.push({ key: "hoist", old_value: existing.hoist, new_value: updated.hoist })
        if (updated.mentionable !== existing.mentionable)
            changes.push({ key: "mentionable", old_value: existing.mentionable, new_value: updated.mentionable })
        recordAudit(state, guildState, request, {
            actionType: AuditLogActions.RoleUpdate,
            targetId: updated.id,
            changes,
        })
        dispatch("GUILD_ROLE_UPDATE", { guild_id: guildState.guild.id, role: updated })
        return answer(request, 200, updated, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })

    const removeRole = (guildState: InternalGuildState, request: TestRequest, existing: WireRole) => {
        guildState.roles.delete(existing.id)
        const sections = guildState.guild.self_assignable_role_sections
        if (
            sections?.some(
                (section) =>
                    section.roles.some((role) => role.id === existing.id) ||
                    section.required_role_ids.includes(existing.id),
            )
        ) {
            const pruned = sections.map((section) =>
                Object.freeze({
                    ...section,
                    roles: Object.freeze(section.roles.filter((role) => role.id !== existing.id)),
                    // Fluxer keeps the last requirement so deletion cannot silently open the section
                    required_role_ids: Object.freeze(
                        section.required_role_ids.filter(
                            (id) => id !== existing.id || section.required_role_ids.length === 1,
                        ),
                    ),
                }),
            )
            guildState.guild = Object.freeze({
                ...guildState.guild,
                self_assignable_role_sections: Object.freeze(pruned),
            })
            state.guilds.set(guildState.guild.id, guildState.guild)
            dispatch("GUILD_UPDATE", guildState.guild)
        }
        for (const [memberId, member] of guildState.members) {
            if (member.roles.includes(existing.id)) {
                guildState.members.set(
                    memberId,
                    Object.freeze({ ...member, roles: Object.freeze(member.roles.filter((r) => r !== existing.id)) }),
                )
            }
        }
        for (const [channelId, channel] of guildState.channels) {
            const existingOverwrites = readWireOverwrites(channel)
            if (existingOverwrites.some((entry) => entry.id === existing.id && entry.type === 0)) {
                guildState.channels.set(
                    channelId,
                    Object.freeze({
                        ...channel,
                        permission_overwrites: Object.freeze(
                            existingOverwrites.filter((entry) => !(entry.id === existing.id && entry.type === 0)),
                        ),
                    }),
                )
            }
        }
        recordAudit(state, guildState, request, {
            actionType: AuditLogActions.RoleDelete,
            targetId: existing.id,
            ...(existing.tags?.bot_id ? { options: { managed_bot_id: existing.tags.bot_id } } : {}),
            changes: [{ key: "name", old_value: existing.name }],
        })
        dispatch("GUILD_ROLE_DELETE", { guild_id: guildState.guild.id, role_id: existing.id })
    }

    const removeBotRoles = (guildState: InternalGuildState, request: TestRequest, user: WireUser) => {
        if (!user.bot) return
        for (const role of guildState.roles.values()) {
            if (role.managed && role.tags?.bot_id === user.id) removeRole(guildState, request, role)
        }
    }

    add("DELETE /guilds/:guildId/roles/:roleId", (request) => {
        const [, , guildId, , roleId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const existing = roleId ? guildState.roles.get(roleId) : undefined
        if (!existing) return notFound(request, "UNKNOWN_ROLE", "Unknown Role")
        if (existing.id === guildState.guild.id)
            return answer(request, 400, { code: "INVALID_ROLE", message: "Cannot delete the default role" })
        const guard = guardWrite({
            request,
            guildState,
            requiredBits: Permissions.ManageRoles,
            checkExtra: () =>
                canManageWorldRole({
                    guild: guildState.guild,
                    actor: currentBotMember(state, guildState),
                    role: existing,
                    roles: guildState.roles,
                }),
        })
        if (guard.denied) return guard.response
        if (existing.managed && (!existing.tags?.bot_id || guildState.members.has(existing.tags.bot_id)))
            return answer(request, 403, { code: "MANAGED_ROLE_CANNOT_BE_DELETED" })
        removeRole(guildState, request, existing)
        return answer(request, 204, undefined, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })

    // Member single-role add/remove
    const changeRole = (request: TestRequest) => {
        const [, , guildId, , userId, , roleId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const member = userId ? guildState.members.get(userId === "@me" ? state.botUser.id : userId) : undefined
        if (!member) return notFound(request, "UNKNOWN_MEMBER", "Unknown Member")
        const role = roleId ? guildState.roles.get(roleId) : undefined
        if (!role || role.id === guildState.guild.id) return notFound(request, "UNKNOWN_ROLE", "Unknown Role")
        const addRole = request.method === "PUT"
        // Fluxer checks prerequisites only for picking a role, even though its request schema still mentions removal
        const section =
            userId === "@me" && guildState.guild.features.includes("SELF_ASSIGNABLE_ROLES_ENABLED")
                ? guildState.guild.self_assignable_role_sections?.find(
                      (group) =>
                          group.roles.some((option) => option.id === role.id) &&
                          (!addRole ||
                              !group.required_role_ids.length ||
                              group.required_role_ids.some((id) => member.roles.includes(id))),
                  )
                : undefined
        const guard = guardWrite({
            request,
            guildState,
            requiredBits: section ? 0n : Permissions.ManageRoles,
            // After ManageRoles, Fluxer reports a managed role before checking the actor's rank
            checkExtra: () =>
                role.managed ||
                section !== undefined ||
                canManageWorldRole({
                    guild: guildState.guild,
                    actor: currentBotMember(state, guildState),
                    role,
                    roles: guildState.roles,
                }),
        })
        if (guard.denied) return guard.response
        if (role.managed) return answer(request, 403, { code: "MANAGED_ROLE_CANNOT_BE_ASSIGNED" })
        if (
            section &&
            addRole &&
            member.communication_disabled_until &&
            Date.parse(member.communication_disabled_until) > state.now()
        )
            return answer(request, 403, { code: "COMMUNICATION_DISABLED" })
        const oldRoles = [...member.roles]
        let nextRoles = addRole ? oldRoles : oldRoles.filter((id) => id !== role.id)
        if (addRole) {
            if (section?.max_roles != null) {
                const choices = new Set(section.roles.map((choice) => choice.id))
                if (section.max_roles === 1) nextRoles = nextRoles.filter((id) => id === role.id || !choices.has(id))
                else if (
                    !oldRoles.includes(role.id) &&
                    nextRoles.filter((id) => choices.has(id)).length >= section.max_roles
                )
                    return answer(request, 400, { code: "MAX_SELF_ASSIGNED_ROLES" })
            }
            if (!nextRoles.includes(role.id)) nextRoles.push(role.id)
        }
        const updated: WireMember = Object.freeze({ ...member, roles: Object.freeze(nextRoles) })
        guildState.members.set(member.user.id, updated)
        recordAudit(state, guildState, request, {
            actionType: AuditLogActions.MemberRoleUpdate,
            targetId: member.user.id,
            ...(section ? { options: { self_assignable: true } } : {}),
            changes: [{ key: "roles", old_value: oldRoles, new_value: nextRoles }],
        })
        dispatch("GUILD_MEMBER_UPDATE", updated)
        return answer(request, 204, undefined, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    }

    add("PUT /guilds/:guildId/members/:userId/roles/:roleId", changeRole)
    add("DELETE /guilds/:guildId/members/:userId/roles/:roleId", changeRole)

    // Match GuildMemberValidationService before comparing hierarchy. Omitted managed roles are unchanged
    const replacementRoles = (guildState: InternalGuildState, member: WireMember, requested: readonly unknown[]) => {
        const next = new Set<string>()
        for (const raw of requested) {
            const id = wireRoleId(raw)
            if (!id) continue
            const role = guildState.roles.get(id)
            if (!role) continue
            if (role.managed && !member.roles.includes(role.id)) return undefined
            next.add(role.id)
        }
        for (const id of member.roles) if (guildState.roles.get(id)?.managed) next.add(id)
        return [...next]
    }

    const analyzeMemberPatch = (body: Record<string, unknown>, member: WireMember) => {
        let requiredBits = 0n
        let needsMemberHierarchy = false
        let isTimeout = false
        const changedRoles: string[] = []
        if ("nick" in body) {
            requiredBits |= Permissions.ManageNicknames
            needsMemberHierarchy = true
        }
        if ("roles" in body && Array.isArray(body.roles)) {
            requiredBits |= Permissions.ManageRoles
            const oldSet = new Set(member.roles)
            const newList = body.roles.filter((r): r is string => typeof r === "string")
            const newSet = new Set(newList)
            for (const id of newList) if (!oldSet.has(id)) changedRoles.push(id)
            for (const id of member.roles) if (!newSet.has(id)) changedRoles.push(id)
        }
        if ("communication_disabled_until" in body) {
            requiredBits |= Permissions.ModerateMembers
            needsMemberHierarchy = true
            isTimeout = true
        }
        if ("mute" in body) {
            requiredBits |= Permissions.MuteMembers
            needsMemberHierarchy = true
        }
        if ("deaf" in body) {
            requiredBits |= Permissions.DeafenMembers
            needsMemberHierarchy = true
        }
        if ("channel_id" in body) {
            requiredBits |= Permissions.MoveMembers
            needsMemberHierarchy = true
        }
        return { requiredBits, needsMemberHierarchy, isTimeout, changedRoles }
    }

    const applyMemberPatch = (body: Record<string, unknown>, member: WireMember): WireMember => {
        const nextNick =
            "nick" in body
                ? body.nick === null || (typeof body.nick === "string" && normalizeText(body.nick) === "")
                    ? null
                    : typeof body.nick === "string"
                      ? normalizeText(body.nick)
                      : member.nick
                : member.nick
        const nextRoles = Array.isArray(body.roles)
            ? Object.freeze(body.roles.filter((r): r is string => typeof r === "string"))
            : member.roles
        const nextTimeout =
            "communication_disabled_until" in body
                ? body.communication_disabled_until === null || body.communication_disabled_until === ""
                    ? null
                    : typeof body.communication_disabled_until === "string"
                      ? body.communication_disabled_until
                      : member.communication_disabled_until
                : member.communication_disabled_until
        return Object.freeze({
            ...member,
            nick: nextNick,
            roles: nextRoles,
            mute: typeof body.mute === "boolean" ? body.mute : member.mute,
            deaf: typeof body.deaf === "boolean" ? body.deaf : member.deaf,
            communication_disabled_until: nextTimeout,
            ...(body.avatar !== undefined
                ? { avatar: body.avatar === "" ? null : (body.avatar as string | null) }
                : {}),
            ...(body.banner !== undefined
                ? { banner: body.banner === "" ? null : (body.banner as string | null) }
                : {}),
            ...(body.accent_color !== undefined ? { accent_color: body.accent_color as number | null } : {}),
        })
    }

    const diffMemberAuditChanges = (member: WireMember, updated: WireMember) => {
        const changes: WireAuditLogChange[] = []
        if (updated.nick !== member.nick) changes.push({ key: "nick", old_value: member.nick, new_value: updated.nick })
        const rolesChanged =
            updated.roles.length !== member.roles.length ||
            updated.roles.some((id, index) => id !== member.roles[index])
        if (rolesChanged) changes.push({ key: "roles", old_value: [...member.roles], new_value: [...updated.roles] })
        if (updated.mute !== member.mute) changes.push({ key: "mute", old_value: member.mute, new_value: updated.mute })
        if (updated.deaf !== member.deaf) changes.push({ key: "deaf", old_value: member.deaf, new_value: updated.deaf })
        if (updated.communication_disabled_until !== member.communication_disabled_until)
            changes.push({
                key: "communication_disabled_until",
                old_value: member.communication_disabled_until,
                new_value: updated.communication_disabled_until,
            })
        return { changes, rolesChanged }
    }

    // Member edit / timeout / self profile
    add("PATCH /guilds/:guildId/members/:userId", (request) => {
        const [, , guildId, , userId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const isSelf = userId === "@me"
        const member = isSelf
            ? currentBotMember(state, guildState)
            : userId
              ? guildState.members.get(userId)
              : undefined
        if (!member) return notFound(request, "UNKNOWN_MEMBER", "Unknown Member")
        let body = isPlainObject(request.body) ? request.body : {}
        if (Array.isArray(body.roles)) {
            const roles = isSelf ? member.roles : replacementRoles(guildState, member, body.roles)
            if (!roles) return answer(request, 403, { code: "MANAGED_ROLE_CANNOT_BE_ASSIGNED" })
            body = { ...body, roles }
        }
        const actor = currentBotMember(state, guildState)
        let violation: TestWorldCapabilityViolation | undefined
        if (!isSelf) {
            const { requiredBits, needsMemberHierarchy, isTimeout, changedRoles } = analyzeMemberPatch(body, member)
            const guard = guardWrite({
                request,
                guildState,
                requiredBits,
                checkExtra: () => {
                    if (
                        needsMemberHierarchy &&
                        !canModerateWorldMember({
                            guild: guildState.guild,
                            actor,
                            target: member,
                            roles: guildState.roles,
                        })
                    )
                        return false
                    if (isTimeout) {
                        const targetPerms = computeWorldMemberPermissions({
                            guild: guildState.guild,
                            member,
                            roles: guildState.roles,
                        })
                        if ((targetPerms & Permissions.Administrator) === Permissions.Administrator) return false
                    }
                    return changedRoles.every((roleId) => {
                        const role = guildState.roles.get(roleId)
                        return (
                            role === undefined ||
                            canManageWorldRole({
                                guild: guildState.guild,
                                actor,
                                role,
                                roles: guildState.roles,
                            })
                        )
                    })
                },
            })
            if (guard.denied) return guard.response
            violation = guard.violation
        }
        const updated = applyMemberPatch(body, member)
        guildState.members.set(member.user.id, updated)
        const { changes, rolesChanged } = diffMemberAuditChanges(member, updated)
        if (!isSelf) {
            const timeoutReason =
                typeof body.timeout_reason === "string" && body.timeout_reason.length > 0
                    ? body.timeout_reason
                    : undefined
            recordAudit(state, guildState, request, {
                actionType:
                    rolesChanged && changes.length === 1
                        ? AuditLogActions.MemberRoleUpdate
                        : AuditLogActions.MemberUpdate,
                targetId: member.user.id,
                ...(timeoutReason === undefined ? {} : { reason: timeoutReason }),
                changes,
            })
        }
        dispatch("GUILD_MEMBER_UPDATE", updated)
        return answer(request, 200, updated, violation ? { capabilityViolation: violation } : undefined)
    })

    // Member kick
    add("DELETE /guilds/:guildId/members/:userId", (request) => {
        const [, , guildId, , userId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const member = userId ? guildState.members.get(userId) : undefined
        if (!member) return notFound(request, "UNKNOWN_MEMBER", "Unknown Member")
        const guard = guardWrite({
            request,
            guildState,
            requiredBits: Permissions.KickMembers,
            checkExtra: () =>
                canModerateWorldMember({
                    guild: guildState.guild,
                    actor: currentBotMember(state, guildState),
                    target: member,
                    roles: guildState.roles,
                }),
        })
        if (guard.denied) return guard.response
        guildState.members.delete(member.user.id)
        removeBotRoles(guildState, request, member.user)
        recordAudit(state, guildState, request, {
            actionType: AuditLogActions.MemberKick,
            targetId: member.user.id,
        })
        dispatch("GUILD_MEMBER_REMOVE", { guild_id: guildState.guild.id, user: member.user })
        return answer(request, 204, undefined, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })

    // Ban / unban
    add("PUT /guilds/:guildId/bans/:userId", (request) => {
        const [, , guildId, , userId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        if (!userId) return notFound(request, "UNKNOWN_USER", "Unknown User")
        const existingMember = guildState.members.get(userId)
        const guard = guardWrite({
            request,
            guildState,
            requiredBits: Permissions.BanMembers,
            checkExtra: () => {
                if (userId === guildState.guild.owner_id || userId === state.botUser.id) return false
                if (!existingMember) return true
                return canModerateWorldMember({
                    guild: guildState.guild,
                    actor: currentBotMember(state, guildState),
                    target: existingMember,
                    roles: guildState.roles,
                })
            },
        })
        if (guard.denied) return guard.response
        const body = isPlainObject(request.body) ? request.body : {}
        const user =
            existingMember?.user ??
            state.users.get(userId) ??
            state.fixtures.user({ id: userId, username: `user-${userId}` })
        state.users.set(user.id, user)
        const reason =
            typeof body.reason === "string" && body.reason.length > 0 ? body.reason : (readAuditReason(request) ?? null)
        const durationSeconds = typeof body.ban_duration_seconds === "number" ? body.ban_duration_seconds : 0
        const deleteSeconds = typeof body.delete_message_seconds === "number" ? body.delete_message_seconds : 0
        const ban: TestWorldBan = Object.freeze({
            user,
            moderator_id: state.botUser.id,
            banned_at: fixtureTimestamp,
            reason,
            expires_at: durationSeconds > 0 ? new Date(fixtureEpochMs + durationSeconds * 1000).toISOString() : null,
        })
        guildState.bans.set(userId, ban)
        if (existingMember) guildState.members.delete(userId)
        removeBotRoles(guildState, request, user)
        for (const id of state.pollVotes.keys()) {
            const message = state.messages.get(id)
            if (
                message?.poll &&
                !pollClosed(message.poll) &&
                (guildState.channels.has(message.channel_id) || guildState.threads.has(message.channel_id))
            ) {
                replaceVotes(state, message, message.poll, guildState.guild.id, userId, [], dispatch)
            }
        }
        if (deleteSeconds > 0) {
            for (const [messageId, message] of state.messages) {
                if (
                    message.author.id === userId &&
                    (guildState.channels.has(message.channel_id) || guildState.threads.has(message.channel_id))
                ) {
                    deleteWorldMessage(state, messageId)
                    state.pinsStore.get(message.channel_id)?.delete(messageId)
                }
            }
        }
        recordAudit(state, guildState, request, {
            actionType: AuditLogActions.MemberBanAdd,
            targetId: userId,
            ...(reason === null ? {} : { reason }),
            ...(deleteSeconds > 0 ? { options: { delete_message_seconds: deleteSeconds } } : {}),
        })
        if (existingMember) dispatch("GUILD_MEMBER_REMOVE", { guild_id: guildState.guild.id, user })
        dispatch("GUILD_BAN_ADD", { guild_id: guildState.guild.id, user })
        return answer(request, 204, undefined, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })

    add("DELETE /guilds/:guildId/bans/:userId", (request) => {
        const [, , guildId, , userId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const existing = userId ? guildState.bans.get(userId) : undefined
        if (!existing) return notFound(request, "UNKNOWN_BAN", "Unknown Ban")
        const guard = guardWrite({
            request,
            guildState,
            requiredBits: Permissions.BanMembers,
        })
        if (guard.denied) return guard.response
        guildState.bans.delete(existing.user.id)
        recordAudit(state, guildState, request, {
            actionType: AuditLogActions.MemberBanRemove,
            targetId: existing.user.id,
        })
        dispatch("GUILD_BAN_REMOVE", { guild_id: guildState.guild.id, user: existing.user })
        return answer(request, 204, undefined, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })
}

function installChannelAndThreadRoutes(ctx: RouteContext): void {
    const { state, answer, notFound, guardWrite, dispatch, add } = ctx

    // Channel create
    add("POST /guilds/:guildId/channels", (request) => {
        const [, , guildId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const body = isPlainObject(request.body) ? request.body : {}
        const hasOverwrites = Array.isArray(body.permission_overwrites) && body.permission_overwrites.length > 0
        const requiredBits = hasOverwrites
            ? Permissions.ManageChannels | Permissions.ManageRoles
            : Permissions.ManageChannels
        const guard = guardWrite({
            request,
            guildState,
            requiredBits,
        })
        if (guard.denied) return guard.response
        const type = typeof body.type === "number" ? body.type : 0
        const baseChannel =
            type === 15 || type === 16
                ? state.fixtures.forumChannel({
                      id: state.fixtures.nextId(),
                      guild_id: guildState.guild.id,
                      type,
                      name: typeof body.name === "string" ? body.name : "forum",
                      topic: typeof body.topic === "string" ? body.topic : null,
                      position: guildState.channels.size,
                      parent_id: typeof body.parent_id === "string" ? body.parent_id : null,
                      nsfw: body.nsfw === true,
                      rate_limit_per_user: typeof body.rate_limit_per_user === "number" ? body.rate_limit_per_user : 0,
                      permission_overwrites: Array.isArray(body.permission_overwrites)
                          ? body.permission_overwrites
                          : [],
                      ...(typeof body.flags === "number" ? { flags: body.flags } : {}),
                  })
                : state.fixtures.channel({
                      id: state.fixtures.nextId(),
                      guild_id: guildState.guild.id,
                      type,
                      name: typeof body.name === "string" ? body.name : "channel",
                      topic: typeof body.topic === "string" ? body.topic : null,
                      position: guildState.channels.size,
                      parent_id: typeof body.parent_id === "string" ? body.parent_id : null,
                      nsfw: body.nsfw === true,
                      rate_limit_per_user: typeof body.rate_limit_per_user === "number" ? body.rate_limit_per_user : 0,
                      permission_overwrites: Array.isArray(body.permission_overwrites)
                          ? body.permission_overwrites
                          : [],
                      ...(typeof body.bitrate === "number" ? { bitrate: body.bitrate } : {}),
                      ...(typeof body.user_limit === "number" ? { user_limit: body.user_limit } : {}),
                      ...(typeof body.url === "string" ? { url: body.url } : {}),
                  })
        const created = Object.freeze(baseChannel) as WireChannel
        guildState.channels.set(created.id, created)
        recordAudit(state, guildState, request, {
            actionType: AuditLogActions.ChannelCreate,
            targetId: created.id,
            changes: [
                { key: "name", new_value: created.name },
                { key: "type", new_value: created.type },
            ],
        })
        dispatch("CHANNEL_CREATE", created)
        return answer(request, 200, created, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })

    const applyThreadPatch = (prev: WireThread, body: Record<string, unknown>): WireThread =>
        Object.freeze({
            ...prev,
            ...(typeof body.name === "string" && body.name !== "" ? { name: body.name } : {}),
            ...(typeof body.rate_limit_per_user === "number" ? { rate_limit_per_user: body.rate_limit_per_user } : {}),
            ...(typeof body.flags === "number" ? { flags: body.flags } : {}),
            ...(Array.isArray(body.applied_tags) ? { applied_tags: body.applied_tags as string[] } : {}),
            thread_metadata: Object.freeze({
                ...prev.thread_metadata,
                ...(typeof body.archived === "boolean" ? { archived: body.archived } : {}),
                ...(typeof body.locked === "boolean" ? { locked: body.locked } : {}),
                ...(typeof body.auto_archive_duration === "number"
                    ? { auto_archive_duration: body.auto_archive_duration }
                    : {}),
                ...(typeof body.invitable === "boolean" ? { invitable: body.invitable } : {}),
            }),
        })

    const applyChannelPatch = (prev: WireChannel, body: Record<string, unknown>, hasOverwrites: boolean): WireChannel =>
        Object.freeze({
            ...prev,
            ...(typeof body.name === "string" && body.name !== "" ? { name: body.name } : {}),
            ...(body.topic !== undefined ? { topic: body.topic === "" ? null : (body.topic as string | null) } : {}),
            ...(typeof body.position === "number" ? { position: body.position } : {}),
            ...(body.parent_id !== undefined
                ? { parent_id: body.parent_id === "" ? null : (body.parent_id as string | null) }
                : {}),
            ...(typeof body.nsfw === "boolean" ? { nsfw: body.nsfw } : {}),
            ...(typeof body.moderators_see_anonymous_votes === "boolean"
                ? { moderators_see_anonymous_votes: body.moderators_see_anonymous_votes }
                : {}),
            ...(typeof body.rate_limit_per_user === "number" ? { rate_limit_per_user: body.rate_limit_per_user } : {}),
            ...(hasOverwrites ? { permission_overwrites: body.permission_overwrites as unknown[] } : {}),
            ...(typeof body.type === "number" ? { type: body.type } : {}),
            ...(body.bitrate !== undefined ? { bitrate: body.bitrate } : {}),
            ...(body.user_limit !== undefined ? { user_limit: body.user_limit } : {}),
            ...(body.url !== undefined ? { url: body.url } : {}),
            ...(typeof body.flags === "number" ? { flags: body.flags } : {}),
        })

    // Channel or thread edit
    add("PATCH /channels/:channelId", (request) => {
        const [, , channelId] = request.path.split("/")
        const loc = channelId ? findChannelLocation(state, channelId) : undefined
        if (!loc || loc.kind === "dm") return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        const body = isPlainObject(request.body) ? request.body : {}
        if (loc.kind === "thread") {
            const guard = guardWrite({
                request,
                guildState: loc.guildState,
                channel: loc.channel,
                thread: loc.thread,
                requiredBits: Permissions.ManageThreads,
            })
            if (guard.denied) return guard.response
            const updated = applyThreadPatch(loc.thread, body)
            loc.guildState.threads.set(updated.id, updated)
            recordAudit(state, loc.guildState, request, {
                actionType: AuditLogActions.ThreadUpdate,
                targetId: updated.id,
                changes:
                    updated.name !== loc.thread.name
                        ? [{ key: "name", old_value: loc.thread.name, new_value: updated.name }]
                        : [],
            })
            dispatch("THREAD_UPDATE", updated)
            return answer(request, 200, updated, guard.violation ? { capabilityViolation: guard.violation } : undefined)
        }
        const prev = loc.channel
        const hasOverwrites = Array.isArray(body.permission_overwrites)
        const requiredBits = hasOverwrites
            ? Permissions.ViewChannel | Permissions.ManageChannels | Permissions.ManageRoles
            : Permissions.ViewChannel | Permissions.ManageChannels
        const guard = guardWrite({
            request,
            guildState: loc.guildState,
            channel: prev,
            requiredBits,
        })
        if (guard.denied) return guard.response
        const updated = applyChannelPatch(prev, body, hasOverwrites)
        loc.guildState.channels.set(updated.id, updated)
        const changes: WireAuditLogChange[] = []
        if (updated.name !== prev.name) changes.push({ key: "name", old_value: prev.name, new_value: updated.name })
        if (updated.topic !== prev.topic)
            changes.push({ key: "topic", old_value: prev.topic, new_value: updated.topic })
        if (updated.nsfw !== prev.nsfw) changes.push({ key: "nsfw", old_value: prev.nsfw, new_value: updated.nsfw })
        if (updated.rate_limit_per_user !== prev.rate_limit_per_user)
            changes.push({
                key: "rate_limit_per_user",
                old_value: prev.rate_limit_per_user,
                new_value: updated.rate_limit_per_user,
            })
        recordAudit(state, loc.guildState, request, {
            actionType: AuditLogActions.ChannelUpdate,
            targetId: updated.id,
            changes,
        })
        dispatch("CHANNEL_UPDATE", updated)
        return answer(request, 200, updated, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })

    // Channel or thread delete
    add("DELETE /channels/:channelId", (request) => {
        const [, , channelId] = request.path.split("/")
        const loc = channelId ? findChannelLocation(state, channelId) : undefined
        if (!loc || loc.kind === "dm") return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        if (loc.kind === "thread") {
            const guard = guardWrite({
                request,
                guildState: loc.guildState,
                channel: loc.channel,
                thread: loc.thread,
                requiredBits: Permissions.ManageThreads,
            })
            if (guard.denied) return guard.response
            loc.guildState.threads.delete(loc.thread.id)
            recordAudit(state, loc.guildState, request, {
                actionType: AuditLogActions.ThreadDelete,
                targetId: loc.thread.id,
                changes: [{ key: "name", old_value: loc.thread.name }],
            })
            dispatch("THREAD_DELETE", {
                id: loc.thread.id,
                guild_id: loc.thread.guild_id,
                parent_id: loc.thread.parent_id,
                type: loc.thread.type,
            })
            return answer(
                request,
                204,
                undefined,
                guard.violation ? { capabilityViolation: guard.violation } : undefined,
            )
        }
        const guard = guardWrite({
            request,
            guildState: loc.guildState,
            channel: loc.channel,
            requiredBits: Permissions.ViewChannel | Permissions.ManageChannels,
        })
        if (guard.denied) return guard.response
        loc.guildState.channels.delete(loc.channel.id)
        for (const [threadId, thread] of loc.guildState.threads)
            if (thread.parent_id === loc.channel.id) loc.guildState.threads.delete(threadId)
        if (request.query.delete_messages === "true") {
            for (const [messageId, message] of state.messages) {
                if (message.channel_id === loc.channel.id) {
                    deleteWorldMessage(state, messageId)
                }
            }
            state.pinsStore.delete(loc.channel.id)
        }
        recordAudit(state, loc.guildState, request, {
            actionType: AuditLogActions.ChannelDelete,
            targetId: loc.channel.id,
            changes: [{ key: "name", old_value: loc.channel.name }],
        })
        dispatch("CHANNEL_DELETE", loc.channel)
        return answer(request, 204, undefined, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })

    // Channel permission overwrites PUT / DELETE
    add("PUT /channels/:channelId/permissions/:overwriteId", (request) => {
        const [, , channelId, , overwriteId] = request.path.split("/")
        const loc = channelId ? findChannelLocation(state, channelId) : undefined
        if (!loc || loc.kind !== "channel" || !overwriteId)
            return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        const body = isPlainObject(request.body) ? request.body : {}
        const type: 0 | 1 = body.type === 1 ? 1 : 0
        const allow = typeof body.allow === "string" ? parseWorldPermissionBits(body.allow, 0n) : 0n
        const deny = typeof body.deny === "string" ? parseWorldPermissionBits(body.deny, 0n) : 0n
        const existingOverwrites = readWireOverwrites(loc.channel)
        const previous = existingOverwrites.find((entry) => entry.id === overwriteId)
        const prevAllow = previous ? parseWorldPermissionBits(previous.allow, 0n) : 0n
        const prevDeny = previous ? parseWorldPermissionBits(previous.deny, 0n) : 0n
        // Fluxer grant rule: Newly allowed bits and bits stopped being denied must be held by the bot in the channel
        const grantedBits = (allow & ~prevAllow) | (prevDeny & ~deny)
        const guard = guardWrite({
            request,
            guildState: loc.guildState,
            channel: loc.channel,
            requiredBits: Permissions.ViewChannel | Permissions.ManageRoles,
            checkExtra: (effective) => grantedBits === 0n || hasAllPermissions(effective, grantedBits),
        })
        if (guard.denied) return guard.response
        const nextEntry: WirePermissionOverwrite = Object.freeze({
            id: overwriteId,
            type,
            allow: allow.toString(),
            deny: deny.toString(),
        })
        const nextList = previous
            ? existingOverwrites.map((entry) => (entry.id === overwriteId ? nextEntry : entry))
            : [...existingOverwrites, nextEntry]
        const updated: WireChannel = Object.freeze({
            ...loc.channel,
            permission_overwrites: Object.freeze(nextList),
        })
        loc.guildState.channels.set(updated.id, updated)
        recordAudit(state, loc.guildState, request, {
            actionType: previous ? AuditLogActions.ChannelOverwriteUpdate : AuditLogActions.ChannelOverwriteCreate,
            targetId: updated.id,
            options: { id: overwriteId, type },
            changes: [
                { key: "allow", ...(previous ? { old_value: previous.allow } : {}), new_value: nextEntry.allow },
                { key: "deny", ...(previous ? { old_value: previous.deny } : {}), new_value: nextEntry.deny },
            ],
        })
        dispatch("CHANNEL_UPDATE", updated)
        return answer(request, 204, undefined, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })

    add("DELETE /channels/:channelId/permissions/:overwriteId", (request) => {
        const [, , channelId, , overwriteId] = request.path.split("/")
        const loc = channelId ? findChannelLocation(state, channelId) : undefined
        if (!loc || loc.kind !== "channel" || !overwriteId)
            return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        const existingOverwrites = readWireOverwrites(loc.channel)
        const previous = existingOverwrites.find((entry) => entry.id === overwriteId)
        const deniedBits = previous ? parseWorldPermissionBits(previous.deny, 0n) : 0n
        const guard = guardWrite({
            request,
            guildState: loc.guildState,
            channel: loc.channel,
            requiredBits: Permissions.ViewChannel | Permissions.ManageRoles,
            checkExtra: (effective) => deniedBits === 0n || hasAllPermissions(effective, deniedBits),
        })
        if (guard.denied) return guard.response
        const nextList = existingOverwrites.filter((entry) => entry.id !== overwriteId)
        const updated: WireChannel = Object.freeze({
            ...loc.channel,
            permission_overwrites: Object.freeze(nextList),
        })
        loc.guildState.channels.set(updated.id, updated)
        recordAudit(state, loc.guildState, request, {
            actionType: AuditLogActions.ChannelOverwriteDelete,
            targetId: updated.id,
            options: { id: overwriteId, type: previous?.type ?? 0 },
        })
        dispatch("CHANNEL_UPDATE", updated)
        return answer(request, 204, undefined, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })

    // Thread creation (standalone, forum post, and from message)
    const handleCreateThread = (request: TestRequest, channelId: string, sourceMessageId?: string): TestResponse => {
        const loc = findChannelLocation(state, channelId)
        if (!loc || loc.kind !== "channel") return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        const body = isPlainObject(request.body) ? request.body : {}
        const isForumPost = isPlainObject(body.message)
        const type = typeof body.type === "number" ? body.type : 11
        const requiredBits = isForumPost
            ? Permissions.ViewChannel | Permissions.SendMessages
            : sourceMessageId !== undefined
              ? Permissions.ViewChannel | Permissions.CreatePublicThreads | Permissions.ReadMessageHistory
              : type === 12
                ? Permissions.ViewChannel | Permissions.CreatePrivateThreads
                : Permissions.ViewChannel | Permissions.CreatePublicThreads
        const guard = guardWrite({
            request,
            guildState: loc.guildState,
            channel: loc.channel,
            requiredBits,
        })
        if (guard.denied) return guard.response
        const threadId = sourceMessageId ?? state.fixtures.nextId()
        const thread = Object.freeze(
            state.fixtures.thread({
                id: threadId,
                guild_id: loc.guildState.guild.id,
                parent_id: loc.channel.id,
                owner_id: state.botUser.id,
                type: isForumPost ? 11 : type,
                name: typeof body.name === "string" ? body.name : "thread",
                rate_limit_per_user: typeof body.rate_limit_per_user === "number" ? body.rate_limit_per_user : 0,
                ...(Array.isArray(body.applied_tags) ? { applied_tags: body.applied_tags as string[] } : {}),
                thread_metadata: Object.freeze({
                    archived: false,
                    auto_archive_duration:
                        typeof body.auto_archive_duration === "number" ? body.auto_archive_duration : 4320,
                    archive_timestamp: fixtureTimestamp,
                    locked: false,
                    ...(!isForumPost && type === 12
                        ? { invitable: typeof body.invitable === "boolean" ? body.invitable : true }
                        : {}),
                    create_timestamp: fixtureTimestamp,
                }),
                member: Object.freeze({ join_timestamp: fixtureTimestamp, flags: 0 }),
            }),
        )
        let responseBody: unknown = thread
        if (isForumPost) {
            const firstMessage = buildWorldMessage(state, {
                channelId: thread.id,
                messageId: thread.id,
                body: body.message as Record<string, unknown>,
                edit: false,
            })
            if (!firstMessage) return answer(request, 400, { code: "INVALID_FORM_BODY" })
            state.messages.set(firstMessage.id, firstMessage)
            responseBody = Object.freeze({ ...thread, message: firstMessage })
        }
        loc.guildState.threads.set(thread.id, thread)
        recordAudit(state, loc.guildState, request, {
            actionType: AuditLogActions.ThreadCreate,
            targetId: thread.id,
            changes: [
                { key: "name", new_value: thread.name },
                { key: "type", new_value: thread.type },
            ],
        })
        dispatch("THREAD_CREATE", thread)
        return answer(
            request,
            201,
            responseBody,
            guard.violation ? { capabilityViolation: guard.violation } : undefined,
        )
    }

    add("POST /channels/:channelId/threads", (request) => {
        const [, , channelId] = request.path.split("/")
        return channelId
            ? handleCreateThread(request, channelId)
            : notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
    })
    add("POST /channels/:channelId/messages/:messageId/threads", (request) => {
        const [, , channelId, , messageId] = request.path.split("/")
        if (!channelId || !messageId) return notFound(request, "UNKNOWN_MESSAGE", "Unknown Message")
        const msg = state.messages.get(messageId)
        if (!msg || msg.channel_id !== channelId) return notFound(request, "UNKNOWN_MESSAGE", "Unknown Message")
        return handleCreateThread(request, channelId, messageId)
    })
}

function installMessagePinAndReactionRoutes(ctx: RouteContext, statefulMessages: boolean): void {
    const { state, answer, notFound, guardWrite, dispatch } = ctx
    type ChannelHandler = (
        request: TestRequest,
        path: readonly string[],
        location: ReturnType<typeof findChannelLocation>,
    ) => TestResponse
    // A deleted channel can retain history. Check access before any message operation can see that history
    const add = (matcher: string, handler: ChannelHandler) => {
        ctx.add(matcher, (request) => {
            const path = request.path.split("/")
            const location = path[2] ? findChannelLocation(state, path[2]) : undefined
            if (ctx.enforcePermissions) {
                if (!location || (location.kind === "thread" && !location.channel))
                    return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
                if (request.method === "GET" && location.kind !== "dm") {
                    const bits = memberPermissions(
                        location.guildState,
                        state.botUser.id,
                        location.channel,
                        location.thread,
                    )
                    if (!hasAllPermissions(bits, Permissions.ViewChannel)) return ctx.forbidden(request)
                }
            }
            return handler(request, path, location)
        })
    }

    // Message reads
    add("GET /channels/:channelId/messages", (request, path, loc) => {
        const [, , channelId] = path
        if (!channelId || !loc) return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        return answer(request, 200, queryChannelMessages(state, request, channelId))
    })
    add("GET /channels/:channelId/messages/:messageId", (request, path) => {
        const [, , channelId, , messageId] = path
        const message = messageId ? state.messages.get(messageId) : undefined
        return message && message.channel_id === channelId
            ? answer(request, 200, message)
            : notFound(request, "UNKNOWN_MESSAGE", "Unknown Message")
    })

    // Single message delete
    add("DELETE /channels/:channelId/messages/:messageId", (request, path, loc) => {
        const [, , channelId, , messageId] = path
        const existing = messageId ? state.messages.get(messageId) : undefined
        if (existing !== undefined && existing.channel_id !== channelId)
            return notFound(request, "UNKNOWN_MESSAGE", "Unknown Message")
        let violation: TestWorldCapabilityViolation | undefined
        if (loc && loc.kind !== "dm") {
            const isOwnMessage = existing !== undefined && existing.author.id === state.botUser.id
            const requiredBits = isOwnMessage
                ? Permissions.ViewChannel
                : Permissions.ViewChannel | Permissions.ManageMessages
            const guard = guardWrite({
                request,
                guildState: loc.guildState,
                channel: loc.channel,
                thread: loc.thread,
                requiredBits,
            })
            if (guard.denied) return guard.response
            violation = guard.violation
        }
        if (messageId) {
            deleteWorldMessage(state, messageId)
            if (channelId) state.pinsStore.get(channelId)?.delete(messageId)
        }
        if (loc && loc.kind !== "dm" && messageId) {
            recordAudit(state, loc.guildState, request, {
                actionType: AuditLogActions.MessageDelete,
                targetId: existing?.author.id ?? null,
                options: { channel_id: channelId!, count: 1 },
            })
            dispatch("MESSAGE_DELETE", {
                id: messageId,
                channel_id: channelId!,
                guild_id: loc.guildState.guild.id,
            })
        } else if (loc && loc.kind === "dm" && messageId) {
            dispatch("MESSAGE_DELETE", { id: messageId, channel_id: channelId! })
        }
        return answer(request, 204, undefined, {
            ...(messageId ? { deletedMessageId: messageId } : {}),
            ...(violation ? { capabilityViolation: violation } : {}),
        })
    })

    // Bulk message delete
    add("POST /channels/:channelId/messages/bulk-delete", (request, path, loc) => {
        const [, , channelId] = path
        if (!loc || loc.kind === "dm") return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        const guard = guardWrite({
            request,
            guildState: loc.guildState,
            channel: loc.channel,
            thread: loc.thread,
            requiredBits: Permissions.ViewChannel | Permissions.ManageMessages,
        })
        if (guard.denied) return guard.response
        const body = isPlainObject(request.body) ? request.body : {}
        const rawIds = Array.isArray(body.message_ids) ? body.message_ids : []
        const deletedIds: string[] = []
        for (const rawId of rawIds) {
            if (typeof rawId !== "string") continue
            const existing = state.messages.get(rawId)
            if (existing !== undefined && existing.channel_id !== channelId) continue
            deleteWorldMessage(state, rawId)
            state.pinsStore.get(channelId!)?.delete(rawId)
            deletedIds.push(rawId)
        }
        recordAudit(state, loc.guildState, request, {
            actionType: AuditLogActions.MessageBulkDelete,
            targetId: channelId!,
            options: { channel_id: channelId!, count: deletedIds.length },
        })
        if (deletedIds.length > 0) {
            dispatch("MESSAGE_DELETE_BULK", {
                ids: deletedIds,
                channel_id: channelId!,
                guild_id: loc.guildState.guild.id,
            })
        }
        return answer(request, 204, undefined, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })

    // Pins (supports both Fluxer's GET /channels/:id/messages/pins and GET /channels/:id/pins)
    const handleGetPins: ChannelHandler = (request, path, loc) => {
        const [, , channelId] = path
        if (!channelId || !loc) return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        return answer(request, 200, queryChannelPins(state, request, channelId))
    }
    add("GET /channels/:channelId/messages/pins", handleGetPins)
    add("GET /channels/:channelId/pins", handleGetPins)

    add("PUT /channels/:channelId/pins/:messageId", (request, path, loc) => {
        const [, , channelId, , messageId] = path
        if (!loc) return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        const message = messageId ? state.messages.get(messageId) : undefined
        if (!message || message.channel_id !== channelId) return notFound(request, "UNKNOWN_MESSAGE", "Unknown Message")
        let violation: TestWorldCapabilityViolation | undefined
        if (loc.kind !== "dm") {
            const guard = guardWrite({
                request,
                guildState: loc.guildState,
                channel: loc.channel,
                thread: loc.thread,
                requiredBits: Permissions.ViewChannel | Permissions.PinMessages,
            })
            if (guard.denied) return guard.response
            violation = guard.violation
        }
        let pinMap = state.pinsStore.get(channelId!)
        if (!pinMap) {
            pinMap = new Map()
            state.pinsStore.set(channelId!, pinMap)
        }
        const pinnedAt = new Date(fixtureEpochMs + ++state.pinSequence * 1_000).toISOString()
        pinMap.set(message.id, pinnedAt)
        state.messages.set(message.id, Object.freeze({ ...message, pinned: true }))
        if (loc.kind === "channel") {
            loc.guildState.channels.set(loc.channel.id, Object.freeze({ ...loc.channel, last_pin_timestamp: pinnedAt }))
        }
        if (loc.kind !== "dm") {
            recordAudit(state, loc.guildState, request, {
                actionType: AuditLogActions.MessagePin,
                targetId: message.author.id,
                options: { channel_id: channelId!, message_id: message.id },
            })
            dispatch("CHANNEL_PINS_UPDATE", {
                channel_id: channelId!,
                guild_id: loc.guildState.guild.id,
                last_pin_timestamp: pinnedAt,
            })
        } else {
            dispatch("CHANNEL_PINS_UPDATE", { channel_id: channelId!, last_pin_timestamp: pinnedAt })
        }
        return answer(request, 204, undefined, violation ? { capabilityViolation: violation } : undefined)
    })

    add("DELETE /channels/:channelId/pins/:messageId", (request, path, loc) => {
        const [, , channelId, , messageId] = path
        if (!loc) return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        const message = messageId ? state.messages.get(messageId) : undefined
        if (!message || message.channel_id !== channelId) return notFound(request, "UNKNOWN_MESSAGE", "Unknown Message")
        let violation: TestWorldCapabilityViolation | undefined
        if (loc.kind !== "dm") {
            const guard = guardWrite({
                request,
                guildState: loc.guildState,
                channel: loc.channel,
                thread: loc.thread,
                requiredBits: Permissions.ViewChannel | Permissions.PinMessages,
            })
            if (guard.denied) return guard.response
            violation = guard.violation
        }
        state.pinsStore.get(channelId!)?.delete(message.id)
        state.messages.set(message.id, Object.freeze({ ...message, pinned: false }))
        const remainingPins = state.pinsStore.get(channelId!)
        let nextLastPin: string | null = null
        let maxPinTime = Number.NEGATIVE_INFINITY
        if (remainingPins) {
            for (const pinnedAt of remainingPins.values()) {
                const parsed = Date.parse(pinnedAt)
                if (parsed >= maxPinTime) {
                    maxPinTime = parsed
                    nextLastPin = pinnedAt
                }
            }
        }
        if (loc.kind === "channel") {
            loc.guildState.channels.set(
                loc.channel.id,
                Object.freeze({ ...loc.channel, last_pin_timestamp: nextLastPin }),
            )
        }
        if (loc.kind !== "dm") {
            recordAudit(state, loc.guildState, request, {
                actionType: AuditLogActions.MessageUnpin,
                targetId: message.author.id,
                options: { channel_id: channelId!, message_id: message.id },
            })
            dispatch("CHANNEL_PINS_UPDATE", {
                channel_id: channelId!,
                guild_id: loc.guildState.guild.id,
                last_pin_timestamp: nextLastPin,
            })
        } else {
            dispatch("CHANNEL_PINS_UPDATE", { channel_id: channelId!, last_pin_timestamp: nextLastPin })
        }
        return answer(request, 204, undefined, violation ? { capabilityViolation: violation } : undefined)
    })

    // Reactions
    add("PUT /channels/:channelId/messages/:messageId/reactions/:emoji/@me", (request, path, loc) => {
        const [, , channelId, , messageId, , rawEmoji] = path
        let violation: TestWorldCapabilityViolation | undefined
        if (loc && loc.kind !== "dm" && messageId && rawEmoji) {
            const key = canonicalReactionKey(safeDecodeUriSegment(rawEmoji))
            const alreadyExists = (state.reactionStore.get(messageId)?.get(key)?.size ?? 0) > 0
            const requiredBits = alreadyExists
                ? Permissions.ViewChannel
                : Permissions.ViewChannel | Permissions.AddReactions
            const guard = guardWrite({
                request,
                guildState: loc.guildState,
                channel: loc.channel,
                thread: loc.thread,
                requiredBits,
            })
            if (guard.denied) return guard.response
            violation = guard.violation
        }
        if (messageId && rawEmoji) {
            const decodedEmoji = safeDecodeUriSegment(rawEmoji)
            const changed = state.recordReaction(messageId, decodedEmoji, state.botUser.id, "add")
            const parsedEmoji = parseTestReactionEmoji(decodedEmoji)
            if (changed && parsedEmoji) {
                dispatch("MESSAGE_REACTION_ADD", {
                    user_id: state.botUser.id,
                    channel_id: channelId!,
                    message_id: messageId,
                    emoji: parsedEmoji.wire,
                    ...(loc && loc.kind !== "dm"
                        ? { guild_id: loc.guildState.guild.id, member: currentBotMember(state, loc.guildState) }
                        : {}),
                })
            }
        }
        return answer(request, 204, undefined, violation ? { capabilityViolation: violation } : undefined)
    })

    add("DELETE /channels/:channelId/messages/:messageId/reactions/:emoji/:userId", (request, path, loc) => {
        const [, , channelId, , messageId, , rawEmoji, userId] = path
        let violation: TestWorldCapabilityViolation | undefined
        if (loc && loc.kind !== "dm") {
            const isOwn = userId === "@me" || userId === state.botUser.id
            const requiredBits = isOwn ? Permissions.ViewChannel : Permissions.ViewChannel | Permissions.ManageMessages
            const guard = guardWrite({
                request,
                guildState: loc.guildState,
                channel: loc.channel,
                thread: loc.thread,
                requiredBits,
            })
            if (guard.denied) return guard.response
            violation = guard.violation
        }
        if (messageId && rawEmoji && userId) {
            const actorId = userId === "@me" ? state.botUser.id : userId
            const decodedEmoji = safeDecodeUriSegment(rawEmoji)
            const changed = state.recordReaction(messageId, decodedEmoji, actorId, "remove")
            const parsedEmoji = parseTestReactionEmoji(decodedEmoji)
            if (changed && parsedEmoji) {
                dispatch("MESSAGE_REACTION_REMOVE", {
                    user_id: actorId,
                    channel_id: channelId!,
                    message_id: messageId,
                    emoji: parsedEmoji.wire,
                    ...(loc && loc.kind !== "dm" ? { guild_id: loc.guildState.guild.id } : {}),
                })
            }
        }
        return answer(request, 204, undefined, violation ? { capabilityViolation: violation } : undefined)
    })

    add("DELETE /channels/:channelId/messages/:messageId/reactions/:emoji", (request, path, loc) => {
        const [, , channelId, , messageId, , rawEmoji] = path
        let violation: TestWorldCapabilityViolation | undefined
        if (loc && loc.kind !== "dm") {
            const guard = guardWrite({
                request,
                guildState: loc.guildState,
                channel: loc.channel,
                thread: loc.thread,
                requiredBits: Permissions.ViewChannel | Permissions.ManageMessages,
            })
            if (guard.denied) return guard.response
            violation = guard.violation
        }
        if (messageId && rawEmoji) {
            const decodedEmoji = safeDecodeUriSegment(rawEmoji)
            const changed = state.reactionStore.get(messageId)?.has(canonicalReactionKey(decodedEmoji))
            state.clearReactions(messageId, decodedEmoji)
            const parsedEmoji = parseTestReactionEmoji(decodedEmoji)
            if (changed && parsedEmoji) {
                dispatch("MESSAGE_REACTION_REMOVE_EMOJI", {
                    channel_id: channelId!,
                    message_id: messageId,
                    emoji: parsedEmoji.wire,
                    ...(loc && loc.kind !== "dm" ? { guild_id: loc.guildState.guild.id } : {}),
                })
            }
        }
        return answer(request, 204, undefined, violation ? { capabilityViolation: violation } : undefined)
    })

    add("DELETE /channels/:channelId/messages/:messageId/reactions", (request, path, loc) => {
        const [, , channelId, , messageId] = path
        let violation: TestWorldCapabilityViolation | undefined
        if (loc && loc.kind !== "dm") {
            const guard = guardWrite({
                request,
                guildState: loc.guildState,
                channel: loc.channel,
                thread: loc.thread,
                requiredBits: Permissions.ViewChannel | Permissions.ManageMessages,
            })
            if (guard.denied) return guard.response
            violation = guard.violation
        }
        if (messageId) {
            state.clearReactions(messageId)
            dispatch("MESSAGE_REACTION_REMOVE_ALL", {
                channel_id: channelId!,
                message_id: messageId,
                ...(loc && loc.kind !== "dm" ? { guild_id: loc.guildState.guild.id } : {}),
            })
        }
        return answer(request, 204, undefined, violation ? { capabilityViolation: violation } : undefined)
    })

    add("GET /channels/:channelId/messages/:messageId/reactions/:emoji/users", (request, path) => {
        const [, , , , messageId, , rawEmoji] = path
        const page =
            messageId && rawEmoji
                ? queryUsers(
                      state,
                      request,
                      state.reactionStore.get(messageId)?.get(canonicalReactionKey(safeDecodeUriSegment(rawEmoji))),
                  )
                : { items: [], has_more: false, next_after: null }
        return answer(request, 200, page)
    })

    // The test control models a human voter. REST requests still authenticate as the bot
    add("PUT /channels/:channelId/polls/:messageId/answers/@me", (request) =>
        answer(request, 403, { code: "BOTS_CANNOT_VOTE", message: "Bots cannot vote" }),
    )

    // Stateful message create & edit
    if (statefulMessages) {
        add("GET /channels/:channelId/polls/:messageId/answers/:answerId", (request, path, location) => {
            const [, , channelId, , id, , answerId] = path
            const message = id ? state.messages.get(id) : undefined
            if (!message || message.channel_id !== channelId)
                return notFound(request, "UNKNOWN_MESSAGE", "Unknown Message")
            const poll = message.poll
            if (!poll) return answer(request, 400, { code: "NOT_A_POLL_MESSAGE" })
            if (!poll.answers.some((a) => String(a.answer_id) === answerId))
                return notFound(request, "UNKNOWN_POLL_ANSWER", "Unknown Poll Answer")
            if (
                (poll.anonymous_voting && !poll.moderators_see_votes) ||
                (!pollClosed(poll) && poll.results_visibility !== 0)
            )
                return ctx.forbidden(request)
            if (poll.anonymous_voting && (!location || location.kind === "dm")) return ctx.forbidden(request)
            if (location && location.kind !== "dm" && (ctx.enforcePermissions || poll.anonymous_voting)) {
                const { guildState, channel, thread } = location
                const bits = memberPermissions(guildState, state.botUser.id, channel, thread)
                const required =
                    Permissions.ViewChannel |
                    Permissions.ReadMessageHistory |
                    (poll.anonymous_voting ? Permissions.SeeVotesOnAnonymousPolls : 0n)
                if (!hasAllPermissions(bits, required)) return ctx.forbidden(request)
            }
            const voters = state.pollVotes.get(message.id)?.voters.get(Number(answerId))
            return answer(request, 200, { users: queryUsers(state, request, voters).items })
        })
        add("POST /channels/:channelId/polls/:messageId/expire", (request, path, location) => {
            const [, , channelId, , id] = path
            const message = id ? state.messages.get(id) : undefined
            if (!message || message.channel_id !== channelId)
                return notFound(request, "UNKNOWN_MESSAGE", "Unknown Message")
            if (!message.poll) return answer(request, 400, { code: "NOT_A_POLL_MESSAGE" })
            if (message.author.id !== state.botUser.id)
                return answer(request, 403, { code: "CANNOT_END_OTHER_USERS_POLL" })
            if (pollClosed(message.poll)) return answer(request, 400, { code: "POLL_EXPIRED" })
            const results = pollResults(state, message.id, message.poll, true)
            const updated = Object.freeze({
                ...message,
                poll: Object.freeze({ ...message.poll, expiry: fixtureTimestamp, results }),
            })
            state.messages.set(message.id, updated)
            if (message.poll.anonymous_voting && !message.poll.moderators_see_votes) state.pollVotes.delete(message.id)
            dispatch("MESSAGE_UPDATE", {
                ...updated,
                ...(location && location.kind !== "dm" ? { guild_id: location.guildState.guild.id } : {}),
            })
            return answer(request, 200, updated)
        })
        add("POST /channels/:channelId/messages", (request, path, loc) => {
            const [, , channelId] = path
            const body = isPlainObject(request.body) ? request.body : {}
            let violation: TestWorldCapabilityViolation | undefined
            if (loc && loc.kind !== "dm") {
                let requiredBits = Permissions.ViewChannel | Permissions.SendMessages
                if (Array.isArray(body.embeds) && body.embeds.length > 0) requiredBits |= Permissions.EmbedLinks
                if (body.poll != null) requiredBits |= Permissions.SendPolls
                if (request.files.length > 0) requiredBits |= Permissions.AttachFiles
                const guard = guardWrite({
                    request,
                    guildState: loc.guildState,
                    channel: loc.channel,
                    thread: loc.thread,
                    requiredBits,
                })
                if (guard.denied) return guard.response
                violation = guard.violation
            }
            const poll = worldPoll(
                body,
                !!loc && loc.kind !== "dm" && loc.channel?.moderators_see_anonymous_votes === true,
            )
            if (body.poll != null && (!poll || (loc?.kind === "dm" && poll.anonymous_voting)))
                return answer(request, 400, { code: "INVALID_FORM_BODY" })
            const base = buildWorldMessage(state, {
                channelId: channelId!,
                messageId: state.fixtures.nextId(),
                body,
                edit: false,
            })
            if (!base) return answer(request, 400, { code: "INVALID_FORM_BODY" })
            const message = poll ? Object.freeze({ ...base, poll }) : base
            state.messages.set(message.id, message)
            dispatch("MESSAGE_CREATE", {
                ...message,
                ...(loc && loc.kind !== "dm" ? { guild_id: loc.guildState.guild.id } : {}),
            })
            return answer(request, 200, message, {
                sentMessage: message,
                ...(violation ? { capabilityViolation: violation } : {}),
            })
        })

        add("PATCH /channels/:channelId/messages/:messageId", (request, path, loc) => {
            const [, , channelId, , messageId] = path
            const stored = messageId ? state.messages.get(messageId) : undefined
            if (stored === undefined || stored.channel_id !== channelId)
                return notFound(request, "UNKNOWN_MESSAGE", "Unknown Message")
            if (stored.poll) return answer(request, 400, { code: "CANNOT_EDIT_POLL_MESSAGE" })
            const body = isPlainObject(request.body) ? request.body : {}
            let violation: TestWorldCapabilityViolation | undefined
            if (loc && loc.kind !== "dm") {
                let requiredBits = Permissions.ViewChannel
                if (Array.isArray(body.embeds) && body.embeds.length > 0) requiredBits |= Permissions.EmbedLinks
                const guard = guardWrite({
                    request,
                    guildState: loc.guildState,
                    channel: loc.channel,
                    thread: loc.thread,
                    requiredBits,
                    checkExtra: () => stored.author.id === state.botUser.id,
                })
                if (guard.denied) return guard.response
                violation = guard.violation
            }
            const message = buildWorldMessage(state, {
                channelId: channelId!,
                messageId: messageId!,
                body,
                edit: true,
                previous: stored,
            })
            if (!message) return answer(request, 400, { code: "INVALID_FORM_BODY" })
            state.messages.set(message.id, message)
            dispatch("MESSAGE_UPDATE", {
                ...message,
                ...(loc && loc.kind !== "dm" ? { guild_id: loc.guildState.guild.id } : {}),
            })
            return answer(request, 200, message, {
                editedMessage: message,
                ...(violation ? { capabilityViolation: violation } : {}),
            })
        })
    }
}

function installWorldRoutes(
    state: WorldState,
    rest: TestWorldRestTarget,
    options: TestWorldInstallOptions | undefined,
): () => void {
    const statefulMessages = options?.statefulMessages !== false
    const onHandled = options?.onHandled
    const enforcePermissions = options?.enforcePermissions ?? state.defaultEnforcePermissions
    const enforceCapabilities = options?.enforceCapabilities ?? state.defaultEnforceCapabilities
    const syncGateway = options?.syncGateway ?? state.defaultSyncGateway
    const emit = options?.emit
    const handles: { remove(): void }[] = []

    const answer: RouteContext["answer"] = (request, status, body, extras) => {
        onHandled?.({
            request,
            status,
            ...(body === undefined ? {} : { body }),
            ...extras,
        })
        return body === undefined ? { status } : { status, body }
    }

    const notFound: RouteContext["notFound"] = (request, code, message) => answer(request, 404, { code, message })
    const forbidden: RouteContext["forbidden"] = (request, capabilityViolation) =>
        answer(
            request,
            403,
            { code: "MISSING_PERMISSIONS", message: "Missing Permissions" },
            capabilityViolation ? { capabilityViolation } : undefined,
        )

    const guardWrite: RouteContext["guardWrite"] = ({
        request,
        guildState,
        channel,
        thread,
        requiredBits,
        checkExtra,
    }) => {
        const effectiveRequiredBits =
            thread !== undefined && (requiredBits & Permissions.SendMessages) === Permissions.SendMessages
                ? (requiredBits & ~Permissions.SendMessages) | Permissions.SendMessagesInThreads
                : requiredBits
        const violation = checkCapabilityDeclaration({
            capabilities: enforceCapabilities,
            method: request.method,
            path: request.path,
            requiredBits: effectiveRequiredBits,
        })
        if (violation !== undefined) {
            state.capabilityViolations.push(violation)
            if (enforceCapabilities?.mode !== "record") return { denied: true, response: forbidden(request, violation) }
        }
        if (enforcePermissions) {
            const effective = memberPermissions(guildState, state.botUser.id, channel, thread)
            if (
                (effectiveRequiredBits !== 0n && !hasAllPermissions(effective, effectiveRequiredBits)) ||
                (checkExtra !== undefined && !checkExtra(effective))
            ) {
                return { denied: true, response: forbidden(request, violation) }
            }
        }
        return { denied: false, violation }
    }

    const guardRead: RouteContext["guardRead"] = ({ request, guildState, requiredBits }) => {
        if (!enforcePermissions || requiredBits === 0n) return undefined
        const effective = memberPermissions(guildState, state.botUser.id)
        return hasAllPermissions(effective, requiredBits) ? undefined : forbidden(request)
    }

    const dispatch = (type: string, payload: unknown) => {
        if (syncGateway && emit !== undefined) emit(type, payload)
    }

    const add = (matcher: string, handler: (request: TestRequest) => TestResponse) => {
        handles.push(rest.respond(matcher, handler))
    }

    const ctx: RouteContext = {
        state,
        enforcePermissions,
        enforceCapabilities,
        syncGateway,
        emit,
        answer,
        notFound,
        forbidden,
        guardWrite,
        guardRead,
        dispatch,
        add,
    }

    installReadAndDmRoutes(ctx)
    installRoleAndMemberRoutes(ctx)
    installChannelAndThreadRoutes(ctx)
    installMessagePinAndReactionRoutes(ctx, statefulMessages)

    // Installations can share a callback and can be removed in any order
    const registration = syncGateway && emit !== undefined ? { emit } : undefined
    if (registration) state.emitters.push(registration)
    return () => {
        if (registration) {
            const index = state.emitters.indexOf(registration)
            if (index >= 0) state.emitters.splice(index, 1)
        }
        for (const handle of handles) handle.remove()
        handles.length = 0
    }
}

function resolvePersonaRoleIds(
    requested: readonly string[] | undefined,
    guildState: InternalGuildState,
    fallback: readonly string[],
): readonly string[] {
    if (requested === undefined) return fallback
    if (!Array.isArray(requested)) throw new TypeError("Persona roles must be an array of role IDs or role names")
    const resolved: string[] = []
    for (const ref of requested) {
        if (typeof ref !== "string" || ref.length === 0)
            throw new TypeError("Persona role references must be nonempty strings")
        if (guildState.roles.has(ref)) {
            if (ref !== guildState.guild.id && !resolved.includes(ref)) resolved.push(ref)
            continue
        }
        let matched: string | undefined
        for (const role of guildState.roles.values()) {
            if (role.name === ref) {
                matched = role.id
                break
            }
        }
        if (matched !== undefined && matched !== guildState.guild.id && !resolved.includes(matched))
            resolved.push(matched)
        else if (matched === undefined && !resolved.includes(ref)) resolved.push(ref)
    }
    return Object.freeze(resolved)
}

function applyCustomPersonas(
    state: WorldState,
    basePersonas: Record<string, TestPersona>,
    customPersonas: Readonly<Record<string, TestWorldPersonaConfig>> | undefined,
): void {
    if (customPersonas === undefined) return
    if (!isPlainObject(customPersonas)) throw new TypeError("Test world personas must be a plain object")
    for (const [name, rawConfig] of Object.entries(customPersonas)) {
        if (!isPlainObject(rawConfig))
            throw new TypeError(`Test world persona ${JSON.stringify(name)} must be an object`)
        const config = rawConfig as TestWorldPersonaConfig
        const existing = basePersonas[name]
        const isDm = config.dm === true || (name === "dm" && config.dm !== false)
        if (isDm) {
            const user = state.fixtures.user({
                ...(existing ? existing.user : { id: state.fixtures.nextId(), username: name, global_name: name }),
                ...config.user,
            })
            state.users.set(user.id, user)
            const dmId = config.channelId ?? existing?.channelId ?? state.fixtures.nextId()
            if (!state.dmChannels.has(dmId)) {
                state.dmChannels.set(
                    dmId,
                    Object.freeze({
                        id: dmId,
                        type: 1,
                        recipients: Object.freeze([user]),
                        name: null,
                        icon: null,
                        owner_id: null,
                        last_message_id: null,
                    }),
                )
            }
            basePersonas[name] = Object.freeze({ name, user, channelId: dmId })
            continue
        }
        const guildState =
            config.guildId !== undefined
                ? (state.guildStates.get(config.guildId) ?? state.primaryGuild)
                : state.primaryGuild
        const user = state.fixtures.user({
            ...(existing ? existing.user : { id: state.fixtures.nextId(), username: name, global_name: name }),
            ...config.user,
        })
        state.users.set(user.id, user)
        const baseRoleIds = existing?.member?.roles ?? []
        const roles = resolvePersonaRoleIds(config.roles, guildState, baseRoleIds)
        const member = Object.freeze(
            state.fixtures.member({
                ...existing?.member,
                ...config.member,
                guild_id: guildState.guild.id,
                user,
                roles: config.member?.roles ?? roles,
            }),
        )
        guildState.members.set(user.id, member)
        basePersonas[name] = Object.freeze({
            name,
            user,
            member,
            channelId: config.channelId ?? existing?.channelId ?? guildState.channel.id,
            guildId: guildState.guild.id,
        })
    }
}

function buildSnapshot(state: WorldState): TestWorldSnapshot {
    const mapToRecord = <T>(map: ReadonlyMap<string, T>): Readonly<Record<string, T>> =>
        Object.freeze(Object.fromEntries(map))
    const allRoles = new Map<string, WireRole>()
    const allChannels = new Map<string, WireChannel>()
    const allThreads = new Map<string, WireThread>()
    const allMembers = new Map<string, WireMember>()
    const allBans = new Map<string, TestWorldBan>()
    const allAuditLogs: WireAuditLogEntry[] = []
    // Populate secondary guilds first so primaryGuild wins on shared user IDs in members/bans
    const orderedGuilds = [
        ...[...state.guildStates.values()].filter((g) => g !== state.primaryGuild),
        state.primaryGuild,
    ]
    for (const guildState of orderedGuilds) {
        for (const [id, role] of guildState.roles) allRoles.set(id, role)
        for (const [id, channel] of guildState.channels) allChannels.set(id, channel)
        for (const [id, thread] of guildState.threads) allThreads.set(id, thread)
        for (const [id, member] of guildState.members) allMembers.set(id, member)
        for (const [id, ban] of guildState.bans) allBans.set(id, ban)
        for (const entry of guildState.auditLogs) allAuditLogs.push(entry)
    }
    allAuditLogs.sort((left, right) => compareSnowflakes(left.id, right.id))
    const pinsRecord: Record<string, readonly string[]> = {}
    for (const [channelId, pinMap] of state.pinsStore) {
        if (pinMap.size === 0) continue
        const ordered = [...pinMap.entries()]
            .sort((left, right) => Date.parse(right[1]) - Date.parse(left[1]))
            .map(([id]) => id)
        pinsRecord[channelId] = Object.freeze(ordered)
    }
    const reactionsRecord: Record<string, readonly TestWorldReactionState[]> = {}
    for (const messageId of state.reactionStore.keys()) {
        const list = state.reactions(messageId)
        if (list.length > 0) reactionsRecord[messageId] = list
    }
    return Object.freeze({
        guilds: mapToRecord(state.guilds),
        roles: mapToRecord(allRoles),
        channels: mapToRecord(allChannels),
        dmChannels: mapToRecord(state.dmChannels),
        threads: mapToRecord(allThreads),
        members: mapToRecord(allMembers),
        users: mapToRecord(state.users),
        messages: mapToRecord(state.messages),
        pins: Object.freeze(pinsRecord),
        reactions: Object.freeze(reactionsRecord),
        bans: mapToRecord(allBans),
        auditLogs: Object.freeze(allAuditLogs),
        capabilityViolations: Object.freeze([...state.capabilityViolations]),
    })
}

/**
 * Create a seeded in-memory Fluxer server with multi-guild state, default roles (@everyone, Moderator and Bot),
 * built-in and custom personas (owner, moderator, member and dm), channels, threads, direct messages, bans, pins,
 * synthetic audit logs, stateful messages, persona voting and reaction tracking.
 * The seeded bot has ordinary messaging permissions. Permission and role hierarchy checks are enabled by default.
 * Supply botPermissions for features such as moderation or channel management. Capability checks and gateway
 * synchronization are optional. Pass the world to createTestClient({ world }) or createTestBot({ world }), or
 * install its REST routes manually with world.install(test.rest).
 * Message writes store decimal embed colors as numbers, defaulting to zero. Invalid colors return HTTP 400 without storing a message or thread.
 * Opening a group DM creates a new channel owned by the bot. Each listed user must share a community with the bot.
 * Register custom responses to simulate privacy settings, lower recipient limits or CAPTCHA challenges
 *
 * @example
 * ```ts
 * import assert from "node:assert/strict"
 * import { Permissions } from "@neontechspace/fluxerly"
 * import { createTestBot, createTestWorld } from "@neontechspace/fluxerly/testing"
 *
 * export async function worldExample() {
 *     const world = createTestWorld({ guild: { name: "Test Community" } })
 *     const required = Permissions.ViewChannel | Permissions.SendMessages
 *     assert.equal(world.permissionsFor("moderator", world.channel.id) & required, required)
 *     const bot = createTestBot({
 *         world,
 *         commands: {
 *             prefix: "!",
 *             commands: {
 *                 guild: {
 *                     execute: async ({ client, message, reply }) => {
 *                         const guild = await client.guilds.fetch(message.guildId!)
 *                         if (guild.isOk()) await reply(guild.value.name)
 *                     },
 *                 },
 *             },
 *         },
 *     })
 *     try {
 *         await bot.ready()
 *         const [reply] = await bot.say("!guild", { persona: "moderator" })
 *         assert.equal(reply?.content, "Test Community")
 *     } finally {
 *         await bot.shutdown()
 *     }
 * }
 * ```
 *
 * @category Testing
 */
export function createTestWorld(options: TestWorldOptions = {}): TestWorld {
    if (typeof options !== "object" || options === null || Array.isArray(options))
        throw new TypeError("Test world options must be a plain object")
    if (options.fixtures !== undefined && !isFixtures(options.fixtures))
        throw new TypeError("Test world fixtures must be created with createFixtures()")
    if (options.enforcePermissions !== undefined && typeof options.enforcePermissions !== "boolean")
        throw new TypeError("Test world enforcePermissions must be a boolean")
    if (options.syncGateway !== undefined && typeof options.syncGateway !== "boolean")
        throw new TypeError("Test world syncGateway must be a boolean")
    const defaultEnforceCapabilities = validateCapabilities(options.enforceCapabilities)

    const fixtures = options.fixtures ?? createFixtures()
    const { user: defaultUserId } = fixtures.ids

    const modUserId = fixtures.nextId()
    const memberUserId = fixtures.nextId()
    const dmChannelId = fixtures.nextId()

    const ownerUser = fixtures.user({ id: defaultUserId, username: "owner", global_name: "Owner" })
    const modUser = fixtures.user({ id: modUserId, username: "moderator", global_name: "Moderator" })
    const memberUser = fixtures.user({ id: memberUserId, username: "member", global_name: "Member" })
    const botUser = fixtures.botUser(options.botUser === undefined ? undefined : { ...options.botUser })

    const users = new Map<string, WireUser>([
        [ownerUser.id, ownerUser],
        [modUser.id, modUser],
        [memberUser.id, memberUser],
        [botUser.id, botUser],
    ])
    const messages = new Map<string, WireMessage>()
    const pinsStore = new Map<string, Map<string, string>>()
    const reactionStore = new Map<string, Map<string, Set<string>>>()

    const dmChannel: TestWorldDmChannel = Object.freeze({
        id: dmChannelId,
        type: 1,
        recipients: Object.freeze([ownerUser]),
        name: null,
        icon: null,
        owner_id: null,
        last_message_id: null,
    })
    const dmChannels = new Map<string, WireDmChannel>([[dmChannel.id, dmChannel]])
    const application: TestWorldApplication = Object.freeze({
        id: botUser.id,
        name: botUser.username,
        icon: botUser.avatar,
        description: "Offline Fluxerly.js test world bot",
        bot_public: true,
        bot_require_code_grant: false,
        verify_key: "test-world-verify-key",
        owner: ownerUser,
    })

    let state!: WorldState
    const primary = createGuildState(
        { fixtures, botUser, ownerUser, modUser, memberUser, users, messages, usePrimaryIds: true },
        options,
        () => state,
    )

    const guilds = new Map<string, WireGuild>([[primary.guildState.guild.id, primary.guildState.guild]])
    const guildStates = new Map<string, InternalGuildState>([[primary.guildState.guild.id, primary.guildState]])

    const recordReaction = (messageId: string, emoji: string, userId: string, action: "add" | "remove") => {
        const key = canonicalReactionKey(emoji)
        let byEmoji = reactionStore.get(messageId)
        if (action === "add") {
            if (!byEmoji) {
                byEmoji = new Map()
                reactionStore.set(messageId, byEmoji)
            }
            let reactors = byEmoji.get(key)
            if (!reactors) {
                reactors = new Set()
                byEmoji.set(key, reactors)
            }
            if (reactors.has(userId)) return false
            reactors.add(userId)
            return true
        }
        const reactors = byEmoji?.get(key)
        if (!reactors?.delete(userId)) return false
        if (reactors.size === 0) byEmoji!.delete(key)
        if (byEmoji!.size === 0) reactionStore.delete(messageId)
        return true
    }

    const clearReactions = (messageId: string, emoji?: string) => {
        if (emoji === undefined) {
            reactionStore.delete(messageId)
            return
        }
        const byEmoji = reactionStore.get(messageId)
        if (!byEmoji) return
        byEmoji.delete(canonicalReactionKey(emoji))
        if (byEmoji.size === 0) reactionStore.delete(messageId)
    }

    const reactions = (messageId: string): readonly TestWorldReactionState[] => {
        const byEmoji = reactionStore.get(messageId)
        if (!byEmoji || byEmoji.size === 0) return Object.freeze([])
        const snapshot: TestWorldReactionState[] = []
        for (const [emoji, reactors] of byEmoji) {
            if (reactors.size === 0) continue
            const userIds = Object.freeze([...reactors].sort(compareSnowflakes))
            snapshot.push(
                Object.freeze({
                    emoji,
                    count: userIds.length,
                    byBot: reactors.has(botUser.id),
                    userIds,
                }),
            )
        }
        return Object.freeze(snapshot)
    }

    state = {
        fixtures,
        botUser,
        application,
        guilds,
        guildStates,
        primaryGuild: primary.guildState,
        dmChannels,
        users,
        messages,
        pinsStore,
        reactionStore,
        pollVotes: new Map(),
        capabilityViolations: [],
        defaultEnforcePermissions: options.enforcePermissions !== false,
        defaultEnforceCapabilities,
        defaultSyncGateway: options.syncGateway === true,
        now: () => clientClocks.get(world)?.at(-1)?.() ?? fixtureEpochMs,
        emitters: [],
        pinSequence: 0,
        recordReaction,
        clearReactions,
        reactions,
    }

    const addGuild = (guildOptions: TestWorldGuildOptions = {}): TestWorldGuild => {
        if (!isPlainObject(guildOptions)) throw new TypeError("Test world guild options must be a plain object")
        const created = createGuildState(
            { fixtures, botUser, ownerUser, modUser, memberUser, users, messages, usePrimaryIds: false },
            guildOptions,
            () => state,
        )
        guilds.set(created.guildState.guild.id, created.guildState.guild)
        guildStates.set(created.guildState.guild.id, created.guildState)
        if (state.defaultSyncGateway)
            state.emitters.at(-1)?.emit("GUILD_CREATE", buildGuildCreatePayload(state, created.guildState))
        return created.guildState.publicView
    }

    if (options.guilds !== undefined) {
        if (!Array.isArray(options.guilds)) throw new TypeError("Test world guilds must be an array")
        for (const extraGuild of options.guilds) addGuild(extraGuild)
    }

    const personaMap: Record<string, TestPersona> = {
        owner: Object.freeze({
            name: "owner",
            user: ownerUser,
            member: primary.ownerMember,
            channelId: primary.guildState.channel.id,
            guildId: primary.guildState.guild.id,
        }),
        moderator: Object.freeze({
            name: "moderator",
            user: modUser,
            member: primary.modMember,
            channelId: primary.guildState.channel.id,
            guildId: primary.guildState.guild.id,
        }),
        member: Object.freeze({
            name: "member",
            user: memberUser,
            member: primary.memberMember,
            channelId: primary.guildState.channel.id,
            guildId: primary.guildState.guild.id,
        }),
        dm: Object.freeze({
            name: "dm",
            user: ownerUser,
            channelId: dmChannel.id,
        }),
    }
    applyCustomPersonas(state, personaMap, options.personas)
    const personas = Object.freeze(personaMap) as TestWorld["personas"]

    const guildCreate = (guildId?: string): WireGuildCreate => {
        const target = guildId === undefined ? primary.guildState : guildStates.get(guildId)
        if (!target) throw new TypeError(`Unknown test world guild ${JSON.stringify(guildId)}`)
        return buildGuildCreatePayload(state, target)
    }

    const world: TestWorld = {
        fixtures,
        get guild() {
            return state.guilds.get(primary.guildState.guild.id) ?? primary.guildState.guild
        },
        guilds,
        botUser,
        get botMember() {
            return currentBotMember(state, primary.guildState)
        },
        application,
        personas,
        get channel() {
            return primary.guildState.channels.get(primary.guildState.channel.id) ?? primary.guildState.channel
        },
        dmChannel,
        roles: primary.guildState.roles,
        channels: primary.guildState.channels,
        dmChannels,
        threads: primary.guildState.threads,
        members: primary.guildState.members,
        users,
        messages,
        bans: primary.guildState.bans,
        auditLogs: primary.guildState.auditLogs,
        enforcePermissions: state.defaultEnforcePermissions,
        syncGateway: state.defaultSyncGateway,
        addGuild,
        getGuild: (guildId: string) => guildStates.get(guildId)?.publicView,
        guildCreate,
        permissionsFor(persona, channelId) {
            const actor = Object.hasOwn(personas, persona) ? personas[persona] : undefined
            if (!actor) throw new TypeError(`Unknown test world persona ${JSON.stringify(persona)}`)
            const location = findChannelLocation(state, channelId)
            if (!location) throw new TypeError(`Unknown test world channel ${JSON.stringify(channelId)}`)
            const userId = actor.user.id
            if (location.kind === "dm")
                return location.dm.recipients.some((recipient) => recipient.id === userId) ? defaultBasePermissions : 0n
            const { guildState, channel, thread } = location
            if (!channel) throw new TypeError(`Missing parent channel for thread ${JSON.stringify(channelId)}`)
            return actor.guildId ? memberPermissions(guildState, userId, channel, thread) : 0n
        },
        vote(messageId, answerIds, options) {
            const message = messages.get(messageId)
            if (!message?.poll) throw new TypeError("No poll on this message")
            const poll = message.poll
            if (pollClosed(poll)) throw new TypeError("This poll is closed")
            const persona = options?.persona ?? "owner"
            const actor = Object.hasOwn(personas, persona) ? personas[persona] : undefined
            if (!actor?.user || actor.user.bot || actor.user.id === botUser.id)
                throw new TypeError("Only a human persona can vote")
            const userId = actor.user.id
            const guildId = checkVoter(state, actor, findChannelLocation(state, message.channel_id))
            if (
                !Array.isArray(answerIds) ||
                new Set(answerIds).size !== answerIds.length ||
                !Array.from(answerIds).every((id) => poll.answers.some((answer) => answer.answer_id === id))
            )
                throw new TypeError("Choose distinct answers from this poll")
            if (!poll.allow_multiselect && answerIds.length > 1) throw new TypeError("Choose only one answer")
            return replaceVotes(state, message, poll, guildId, userId, answerIds, state.emitters.at(-1)?.emit)
        },
        pollVotes(messageId, persona = "owner") {
            const poll = messages.get(messageId)?.poll
            const userId = personas[persona]?.user?.id
            if (!userId || !poll || poll.anonymous_voting || (!pollClosed(poll) && poll.results_visibility !== 0))
                return undefined
            const voters = state.pollVotes.get(messageId)?.voters
            return Object.freeze(
                poll.answers.map((answer) => answer.answer_id).filter((id) => voters?.get(id)?.has(userId)),
            )
        },
        reactions,
        recordReaction,
        clearReactions,
        snapshot: () => buildSnapshot(state),
        capabilityViolations: () => Object.freeze([...state.capabilityViolations]),
        install: (rest, installOptions) => installWorldRoutes(state, rest, installOptions),
    }
    Object.defineProperty(world, testWorldBrand, { value: true })
    return Object.freeze(world)
}
