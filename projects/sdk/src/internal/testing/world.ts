/**
 * Seeded in-memory Fluxer server for offline testing, the CLI simulator and the browser playground.
 * Invariant: Zero Node.js, Effect or Buffer imports so browser bundles and default testing entry points share the exact
 * same world state, permission enforcement, role hierarchy and REST route handlers.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type { RestRoutes } from "#sdk/rest-routes"
import { AuditLogActions } from "../../audit-logs.js"
import { Permissions } from "../../guilds.js"
import { MessageFlags, MessageType } from "../../messages.js"
import { integerInRange } from "../decode/primitives.js"
import { groupRecipientIds } from "../group-dm.js"
import { normalizeChannelName, normalizeText } from "../text-normalize.js"
import {
    createFixtures,
    fixtureTimestamp,
    type Fixtures,
    type WireAttachment,
    type WireAuditLogChange,
    type WireAuditLogEntry,
    type WireChannel,
    type WireDmChannel,
    type WireForumChannel,
    type WireGuild,
    type WireGuildCreate,
    type WireMember,
    type WireMessage,
    type WirePermissionOverwrite,
    type WireRole,
    type WireThread,
    type WireUser,
    type WireWebhook,
} from "./fixtures.js"
import { gatewayBotAnswer } from "./discovery.js"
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
import { readContentMentions, resolveWorldMentions } from "./world-mentions.js"
import {
    accountOf,
    embedsKeptOnTextChange,
    forwardSnapshot,
    isDeletable,
    isPlainObject,
    isReply,
    isWritten,
    messageEvent,
    messageResponse,
    parseTestReactionEmoji,
    pinnedResponse,
    readMessageParts,
    requestId,
    sendableFlags,
    sentStickers,
    snowflakeTime,
    messageBody,
    webhookMessageResponse,
    type MessageParts,
    type MessageSource,
} from "./world-messages.js"
import {
    WorldRefusal,
    allPermissionBits,
    canManageWorldRole,
    canModerateWorldMember,
    checkCapabilityDeclaration,
    computeWorldMemberPermissions,
    hasAllPermissions,
    normalizeChannelOverwrite,
    overwriteGrants,
    parseWorldPermissionBits,
    readRequestedOverwrite,
    readWireOverwrites,
    requestedBits,
    sameOverwrites,
} from "./world-permissions.js"
import {
    assertThreadFlags,
    assertThreadPatch,
    assertThreadWrite,
    canViewWorldThread,
    ignoringTimeout,
    patchNeedsModerator,
    pinsPost,
    readThreadPatch,
    refuseSilenced,
    resolveWorldTags,
    textThreadParentTypes,
    threadCreateBits,
    threadOnlyTypes,
    type WorldActor,
    type WorldThreadActor,
} from "./world-threads.js"
import {
    auditedWebhook,
    carriesToken,
    isIncoming,
    maxChannelWebhooks,
    maxGuildWebhooks,
    readWebhookAvatar,
    readWebhookName,
    webhookAuthor,
    webhookChanges,
    webhookMentions,
    webhookResponse,
    webhookTokenResponse,
} from "./world-webhooks.js"

const testWorldBrand = Symbol.for("fluxerly.testing.world")
const clientClocks = new WeakMap<TestWorld, Array<() => number>>()
const worldStates = new WeakMap<TestWorld, WorldState>()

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
    "webhooks",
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
/** Community channels that hold messages themselves: Text, voice, announcement and stage */
const textChannelTypes: ReadonlySet<number> = new Set([0, 2, 5, 13])
const maxReactionsPerMessage = 30
const maxGuildChannels = 500
const maxChannelsPerCategory = 50
const nonceLifetimeMs = 300_000
const webhookActions: ReadonlySet<number> = new Set([
    AuditLogActions.WebhookCreate,
    AuditLogActions.WebhookUpdate,
    AuditLogActions.WebhookDelete,
])
const fixtureEpochMs = Date.parse(fixtureTimestamp)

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

const reactionWireKey = (emoji: { readonly name: string; readonly id?: string | null }) =>
    emoji.id == null ? emoji.name : `${emoji.name}:${emoji.id}`

/** Find the stored key of a reaction. A custom emoji is its ID, whatever name a caller gives it */
function reactionKey(stored: ReadonlyMap<string, unknown> | undefined, raw: string): string {
    const parsed = parseTestReactionEmoji(raw)
    if (parsed?.wire.id === undefined) return parsed?.key ?? raw
    for (const key of stored?.keys() ?? []) if (key.endsWith(`:${parsed.wire.id}`)) return key
    return parsed.key
}

/**
 * Whether text can be one Unicode emoji. Fluxer refuses plain words as reactions. Unicode counts the information sign
 * (U+2139) as a letter, although it is an emoji
 */
const looksLikeEmoji = (text: string) =>
    /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u20e3]/u.test(text) &&
    !/[\p{L}\s]/u.test(text.replaceAll("\u2139", ""))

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
    readonly webhooks: Map<string, WireWebhook>
    readonly auditLogs: WireAuditLogEntry[]
    readonly publicView: TestWorldGuild
}

interface WorldState extends MessageSource {
    readonly application: TestWorldApplication
    readonly guilds: Map<string, WireGuild>
    readonly guildStates: Map<string, InternalGuildState>
    readonly primaryGuild: InternalGuildState
    readonly dmChannels: Map<string, WireDmChannel>
    readonly users: Map<string, WireUser>
    readonly messages: Map<string, WireMessage>
    /** The message a sender's nonce already sent, keyed by both. Fluxer keeps each one for five minutes */
    readonly nonces: Map<string, { readonly messageId: string; readonly channelId: string; readonly until: number }>
    /** Threads started from a message, which keep a starter entry after that message is deleted */
    readonly startedThreads: Set<string>
    readonly pinsStore: Map<string, Map<string, string>>
    /** Latest pin time of each direct message, which Fluxer keeps after an unpin */
    readonly dmPins: Map<string, string>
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

/** Channels and threads Fluxer shows the bot, leaving out hidden ones where permissions are checked */
function visibleChannels(state: WorldState, guildState: InternalGuildState, enforced: boolean) {
    return {
        channels: [...guildState.channels.values()].filter((channel) =>
            botCanSee(state, enforced, { kind: "channel", guildState, channel, thread: undefined }),
        ),
        threads: [...guildState.threads.values()].filter((thread) =>
            botCanSee(state, enforced, {
                kind: "thread",
                guildState,
                channel: guildState.channels.get(thread.parent_id),
                thread,
            }),
        ),
    }
}

function buildGuildCreatePayload(state: WorldState, guildState: InternalGuildState): WireGuildCreate {
    const wireMembers = [...guildState.members.values()].map((entry) => {
        const { guild_id: _, ...member } = entry
        return member
    })
    const visible = visibleChannels(state, guildState, state.defaultEnforcePermissions)
    return state.fixtures.guildCreate({
        id: guildState.guild.id,
        guild: { ...guildState.guild },
        roles: [...guildState.roles.values()],
        channels: visible.channels,
        threads: visible.threads,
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
        readonly webhooks: Map<string, WireWebhook>
    },
    options: TestWorldGuildOptions,
): void {
    const { fixtures, guild, channel, roles, channels, threads, members, users, messages, bans, webhooks } = target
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
            learnAuthor(users, message)
        }
    }
    if (options.bans !== undefined) {
        if (!Array.isArray(options.bans)) throw new TypeError("Test world bans must be an array")
        for (const ban of options.bans) {
            bans.set(ban.user.id, Object.freeze({ ...ban }))
            if (!users.has(ban.user.id)) users.set(ban.user.id, ban.user)
        }
    }
    if (options.webhooks !== undefined) {
        if (!Array.isArray(options.webhooks)) throw new TypeError("Test world webhooks must be an array")
        const creator = users.get(guild.owner_id)
        for (const override of options.webhooks) {
            const webhook = fixtures.webhook({
                guild_id: guild.id,
                channel_id: channel.id,
                ...(creator ? { user: creator } : {}),
                ...override,
            })
            webhooks.set(webhook.id, Object.freeze(webhook))
        }
    }
}

/** Remember the account that wrote a message, so the bot can fetch it */
function learnAuthor(users: Map<string, WireUser>, message: WireMessage): void {
    const id = accountOf(message)
    if (id !== undefined && !users.has(id)) users.set(id, message.author)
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
    const webhooks = new Map<string, WireWebhook>()
    const auditLogs: WireAuditLogEntry[] = []

    seedGuildOptions(
        { fixtures, guild, channel, roles, channels, threads, members, users, messages, bans, webhooks },
        options,
    )

    const guildState: InternalGuildState = {
        guild,
        initialBotMember: botMember,
        channel,
        roles,
        channels,
        threads,
        members,
        bans,
        webhooks,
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
        webhooks,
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

type ChannelLocation = ReturnType<typeof findChannelLocation>
type GuildLocation = Exclude<NonNullable<ChannelLocation>, { readonly kind: "dm" }>

/** The community side of a location. Direct messages have no permissions, timeouts or audit log */
const guildOf = (location: ChannelLocation): GuildLocation | undefined =>
    location === undefined || location.kind === "dm" ? undefined : location

/** The bot's standing in a channel, or an unlimited one where a test switched permission checks off */
function botActor(
    state: WorldState,
    enforced: boolean,
    location: { guildState: InternalGuildState; channel?: WireChannel | undefined; thread?: WireThread | undefined },
): WorldActor {
    if (!enforced) return { permissions: allPermissionBits, isOwner: false, timedOut: false }
    const { guildState, channel, thread } = location
    const id = state.botUser.id
    const until = guildState.members.get(id)?.communication_disabled_until
    return {
        permissions: memberPermissions(guildState, id, channel, thread),
        isOwner: guildState.guild.owner_id === id,
        timedOut: until != null && Date.parse(until) > state.now(),
    }
}

const inThread = (state: WorldState, actor: WorldActor, thread: WireThread): WorldThreadActor => ({
    ...actor,
    thread,
    ownsThread: thread.owner_id === state.botUser.id,
})

/** Whether the bot can see a channel. A thread follows its parent, and a private one its member list too */
function botCanSee(state: WorldState, enforced: boolean, location: GuildLocation): boolean {
    const actor = botActor(state, enforced, location)
    return (
        hasAllPermissions(actor.permissions, Permissions.ViewChannel) &&
        (location.thread === undefined || canViewWorldThread(inThread(state, actor, location.thread)))
    )
}

/** Without Read Message History, only messages newer than the community's history cutoff can be read */
function botCanRead(state: WorldState, enforced: boolean, location: ChannelLocation, messageId: string): boolean {
    const target = guildOf(location)
    if (!target || hasAllPermissions(botActor(state, enforced, target).permissions, Permissions.ReadMessageHistory))
        return true
    const { message_history_cutoff: cutoff } = target.guildState.guild as { message_history_cutoff?: unknown }
    return typeof cutoff === "string" && decimalIdPattern.test(messageId)
        ? snowflakeTime(messageId) >= Date.parse(cutoff)
        : false
}

/** The first entry of a thread started from a message. Fluxer builds it on every read and never stores it */
function threadStarter(state: WorldState, location: ChannelLocation): WireMessage | undefined {
    if (location?.kind !== "thread" || !textThreadParentTypes.has(location.channel?.type ?? 0)) return undefined
    const { thread, guildState } = location
    const source = state.messages.get(thread.id)
    const present = source?.channel_id === thread.parent_id
    if (!present && !state.startedThreads.has(thread.id)) return undefined
    return state.fixtures.message({
        id: thread.id,
        guild_id: undefined,
        channel_id: thread.id,
        author: present ? source.author : (state.users.get(thread.owner_id) ?? state.botUser),
        type: MessageType.ThreadStarterMessage,
        content: "",
        message_reference: {
            channel_id: thread.parent_id,
            message_id: thread.id,
            guild_id: guildState.guild.id,
            type: 0,
        },
    })
}

function queryChannelMessages(
    state: WorldState,
    request: TestRequest,
    channelId: string,
    location: ChannelLocation,
): readonly WireMessage[] {
    const limit = parseLimit(request.query.limit, 50, 100)
    const around = request.query.around
    const before = around === undefined ? request.query.before : undefined
    const after = around === undefined ? request.query.after : undefined
    const starter = threadStarter(state, location)
    const matching = [...state.messages.values(), ...(starter ? [starter] : [])].filter((message) => {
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

/** Fluxer lists the highest role first and, at one position, the older role first */
function highestRolesFirst(guildState: InternalGuildState): readonly WireRole[] {
    return [...guildState.roles.values()].sort(
        (left, right) => right.position - left.position || compareSnowflakes(left.id, right.id),
    )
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
    readable: (messageId: string) => boolean,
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
        if (!message || message.channel_id !== channelId || !readable(messageId)) continue
        if (before !== undefined && Date.parse(pinnedAt) >= Date.parse(before)) continue
        entries.push({
            message: pinnedResponse(state, message),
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
    const webhooks = new Map<string, ReturnType<typeof auditedWebhook>>()
    for (const entry of pageEntries) {
        if (webhookActions.has(entry.action_type)) {
            const webhook = guildState.webhooks.get(entry.target_id ?? "")
            if (webhook) webhooks.set(webhook.id, auditedWebhook(webhook))
            const creator = entry.changes?.find((change) => change.key === "creator_id")?.old_value
            if (typeof creator === "string") userIds.add(creator)
        }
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
    return { audit_log_entries: pageEntries, users, webhooks: [...webhooks.values()], threads }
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
    emit: ((type: string, payload: object) => void) | undefined,
): readonly TestReplayEvent[] {
    const votes = state.pollVotes.get(message.id) ?? { initial: poll.results, voters: new Map<number, Set<string>>() }
    const { voters } = votes
    const events: { type: string; payload: object }[] = []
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

function deleteWorldMessage(state: WorldState, message: WireMessage) {
    state.messages.delete(message.id)
    state.clearReactions(message.id)
    state.pollVotes.delete(message.id)
    state.pinsStore.get(message.channel_id)?.delete(message.id)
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
    // The audit header names the entry. The reason of a ban or timeout fills in when there is none
    const reason = readAuditReason(request) ?? entry.reason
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

const noted = (violation: TestWorldCapabilityViolation | undefined) =>
    violation ? { capabilityViolation: violation } : undefined

interface PermissionCheck {
    readonly request: TestRequest
    readonly guildState: InternalGuildState
    readonly channel?: WireChannel | undefined
    readonly thread?: WireThread | undefined
    readonly requiredBits: bigint
    readonly checkExtra?: (effectivePermissions: bigint) => boolean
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
    /**
     * Find a channel as Fluxer does before any channel operation: A hidden or missing one is unknown, and one in a
     * community the bot left is forbidden. Returns undefined for a missing channel where checks are switched off
     */
    readonly enter: (channelId: string | undefined) => ChannelLocation
    readonly actor: (location: {
        guildState: InternalGuildState
        channel?: WireChannel | undefined
        thread?: WireThread | undefined
    }) => WorldActor
    /** Check declared capabilities and actual permissions, throwing the refusal. Returns a violation that was only recorded */
    readonly require: (input: PermissionCheck) => TestWorldCapabilityViolation | undefined
    readonly guardWrite: (
        input: PermissionCheck,
    ) =>
        | { readonly denied: true; readonly response: TestResponse }
        | { readonly denied: false; readonly violation: TestWorldCapabilityViolation | undefined }
    readonly guardRead: (input: {
        readonly request: TestRequest
        readonly guildState: InternalGuildState
        readonly requiredBits: bigint
    }) => TestResponse | undefined
    readonly dispatch: (type: string, payload: object) => void
    /** Announce a channel change the way the bot sees it: Losing sight of a channel looks like its deletion */
    readonly dispatchChannel: (
        guildState: InternalGuildState,
        before: WireChannel | undefined,
        after: WireChannel | undefined,
    ) => void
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
            ? answer(request, 200, highestRolesFirst(guildState))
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
            ? answer(request, 200, visibleChannels(state, guildState, ctx.enforcePermissions).channels)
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
        const active = visibleChannels(state, guildState, ctx.enforcePermissions).threads.filter(
            (thread) => !thread.thread_metadata.archived,
        )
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
        const loc = ctx.enter(channelId)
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
    add("GET /gateway/bot", (request) => answer(request, 200, gatewayBotAnswer(state.guildStates.size)))
    add("GET /oauth2/applications/@me", (request) => answer(request, 200, state.application))
    add("POST /channels/:channelId/typing", (request) => {
        const loc = ctx.enter(request.path.split("/")[2])
        if (loc?.kind === "channel" && !textChannelTypes.has(loc.channel.type))
            throw new WorldRefusal(400, "CANNOT_SEND_MESSAGES_IN_NON_TEXT_CHANNEL")
        return answer(request, 204)
    })
}

type WorldSectionInput = RestRoutes["PUT /guilds/{guild_id}/self-assignable-roles"]["input"]["body"]["sections"]

// Raw REST requests can bypass the SDK's section encoder. Fluxer trims text and accepts integer IDs on the wire
function parseWorldSections(value: unknown): WorldSectionInput | undefined {
    if (!Array.isArray(value) || value.length > 10) return undefined
    const sections: WorldSectionInput[number][] = []
    for (const section of value) {
        if (!isPlainObject(section) || !Array.isArray(section.roles) || !integerInRange(section.roles.length, 1, 25))
            return undefined
        const id = requestId(section.id)
        if (section.id !== undefined && !id) return undefined
        const { content = "", max_roles = null, required_role_ids = [] } = section
        if (typeof content !== "string" || normalizeText(content).length > 1000) return undefined
        if (max_roles !== null && !integerInRange(max_roles, 1, 25)) return undefined
        if (!Array.isArray(required_role_ids) || required_role_ids.length > 25) return undefined
        const required = required_role_ids.map(requestId)
        if (!required.every((roleId) => roleId !== undefined)) return undefined
        const roles = []
        for (const role of section.roles) {
            if (!isPlainObject(role)) return undefined
            const roleId = requestId(role.id)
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
        dispatch("GUILD_UPDATE", { ...guild, soundboard: false })
        return answer(request, 200, sections, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })

    // Role CRUD
    add("POST /guilds/:guildId/roles", (request) => {
        const [, , guildId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const body = isPlainObject(request.body) ? request.body : {}
        // Without a permissions field, Fluxer copies the everyone role, which needs no permission of its own
        const chosen = typeof body.permissions === "string" ? requestedBits(body.permissions) : undefined
        const permissions = chosen ?? requestedBits(guildState.roles.get(guildState.guild.id)?.permissions)
        const guard = guardWrite({
            request,
            guildState,
            requiredBits: Permissions.ManageRoles,
            checkExtra: (effective) => chosen === undefined || hasAllPermissions(effective, chosen),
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
                permissions: permissions.toString(),
                // Fluxer reads hoist and mentionable only when a role is edited
                hoist: false,
                mentionable: false,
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
        const isEveryone = existing.id === guildState.guild.id
        const newPerms = typeof body.permissions === "string" ? requestedBits(body.permissions) : undefined
        const guard = guardWrite({
            request,
            guildState,
            requiredBits: Permissions.ManageRoles,
            checkExtra: (effective) =>
                (isEveryone
                    ? currentBotMember(state, guildState).roles.some(
                          (id) => (guildState.roles.get(id)?.position ?? 0) > existing.position,
                      ) || guildState.guild.owner_id === state.botUser.id
                    : canManageWorldRole({
                          guild: guildState.guild,
                          actor: currentBotMember(state, guildState),
                          role: existing,
                          roles: guildState.roles,
                      })) &&
                // Fluxer checks every permission the role ends up with, including the ones it already had
                (newPerms === undefined || hasAllPermissions(effective, newPerms)),
        })
        if (guard.denied) return guard.response
        const updated: WireRole = Object.freeze({
            ...existing,
            ...(typeof body.color === "number" ? { color: body.color } : {}),
            ...(newPerms === undefined ? {} : { permissions: newPerms.toString() }),
            // The everyone role keeps its name and display settings
            ...(isEveryone
                ? {}
                : {
                      ...(typeof body.name === "string" ? { name: body.name } : {}),
                      ...(body.hoist_position !== undefined
                          ? { hoist_position: body.hoist_position as number | null }
                          : {}),
                      ...(typeof body.hoist === "boolean" ? { hoist: body.hoist } : {}),
                      ...(typeof body.mentionable === "boolean" ? { mentionable: body.mentionable } : {}),
                  }),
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
            dispatch("GUILD_UPDATE", { ...guildState.guild, soundboard: false })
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
        if (existing.id === guildState.guild.id) return notFound(request, "UNKNOWN_ROLE", "Unknown Role")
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
            const id = requestId(raw)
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
        return changes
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
        if (isSelf && body.nick !== undefined && ctx.enforcePermissions) {
            const { permissions, timedOut } = ctx.actor({ guildState })
            if (!hasAllPermissions(permissions, Permissions.ChangeNickname)) {
                // Fluxer drops a nickname the bot may not set and still succeeds
                const { nick: _, ...rest } = body
                body = rest
            } else if (timedOut) throw new WorldRefusal(403, "COMMUNICATION_DISABLED")
        }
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
        const changes = diffMemberAuditChanges(member, updated)
        const timeoutReason =
            typeof body.timeout_reason === "string" && body.timeout_reason.length > 0 ? body.timeout_reason : undefined
        // Fluxer logs every edit of a member this way, including new roles and the bot's own profile
        recordAudit(state, guildState, request, {
            actionType: AuditLogActions.MemberUpdate,
            targetId: member.user.id,
            ...(timeoutReason === undefined ? {} : { reason: timeoutReason }),
            changes,
        })
        dispatch("GUILD_MEMBER_UPDATE", updated)
        return answer(request, 200, updated, violation ? { capabilityViolation: violation } : undefined)
    })

    const outranks = (guildState: InternalGuildState, target: WireMember) =>
        canModerateWorldMember({
            guild: guildState.guild,
            actor: currentBotMember(state, guildState),
            target,
            roles: guildState.roles,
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
        })
        if (guard.denied) return guard.response
        // Fluxer treats the owner and the bot itself as nobody it can kick
        if (member.user.id === guildState.guild.owner_id || member.user.id === state.botUser.id)
            throw new WorldRefusal(404, "UNKNOWN_MEMBER")
        if (ctx.enforcePermissions && !outranks(guildState, member)) throw new WorldRefusal(403, "MISSING_PERMISSIONS")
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
        })
        if (guard.denied) return guard.response
        if (userId === state.botUser.id) throw new WorldRefusal(404, "UNKNOWN_MEMBER")
        const user = existingMember?.user ?? state.users.get(userId)
        if (!user) throw new WorldRefusal(404, "UNKNOWN_USER")
        if (ctx.enforcePermissions && existingMember && !outranks(guildState, existingMember))
            throw new WorldRefusal(403, "MISSING_PERMISSIONS")
        const body = isPlainObject(request.body) ? request.body : {}
        const reason = typeof body.reason === "string" && body.reason.length > 0 ? body.reason : null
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
            for (const message of state.messages.values()) {
                if (
                    message.author.id === userId &&
                    (guildState.channels.has(message.channel_id) || guildState.threads.has(message.channel_id))
                ) {
                    deleteWorldMessage(state, message)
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
        const guard = guardWrite({
            request,
            guildState,
            requiredBits: Permissions.BanMembers,
        })
        if (guard.denied) return guard.response
        const existing = userId ? guildState.bans.get(userId) : undefined
        if (!existing) throw WorldRefusal.field("user_id", "USER_IS_NOT_BANNED")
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
    const { state, answer, notFound, guardWrite, dispatch, dispatchChannel, add } = ctx

    /** Read a complete overwrite list. Entries keep the order given, and a later entry for one target replaces it */
    const readOverwrites = (
        guildState: InternalGuildState,
        raw: readonly unknown[],
        existing?: readonly WirePermissionOverwrite[],
    ) => {
        const entries = new Map<string, WirePermissionOverwrite>()
        raw.forEach((item, index) => {
            const id = isPlainObject(item) ? requestId(item.id) : undefined
            if (!isPlainObject(item) || id === undefined) throw new WorldRefusal(400, "INVALID_FORM_BODY")
            const entry = readRequestedOverwrite(
                { id, type: item.type, allow: item.allow, deny: item.deny },
                {
                    guildId: guildState.guild.id,
                    roles: guildState.roles,
                    path: `permission_overwrites.${index}.id`,
                    existing: existing?.find((current) => current.id === id),
                    creating: existing === undefined,
                },
            )
            entries.set(id, entry)
        })
        return Object.freeze([...entries.values()])
    }

    /** Text, announcement, forum and media channel names lose capitals, spaces and most punctuation */
    const channelName = (guildState: InternalGuildState, type: number, raw: string) => {
        const name = normalizeChannelName(raw)
        if (name.length < 1 || name.length > 100) throw WorldRefusal.field("name", "STRING_LENGTH_INVALID")
        const free =
            !(textThreadParentTypes.has(type) || threadOnlyTypes.has(type)) ||
            guildState.guild.features.includes("TEXT_CHANNEL_FLEXIBLE_NAMES")
        if (free) return name
        return (
            name
                .toLowerCase()
                .replace(/\s+/g, "-")
                .replace(/[!"#$%&'()*+,/:;<=>?@[\\\]^`{|}~]/g, "") || "-"
        )
    }

    const parentCategory = (guildState: InternalGuildState, type: number, parentId: string) => {
        if (type === 4) throw WorldRefusal.field("parent_id", "CATEGORIES_CANNOT_HAVE_PARENTS")
        const parent = guildState.channels.get(parentId)
        if (!parent) throw WorldRefusal.field("parent_id", "INVALID_PARENT_CHANNEL")
        if (parent.type !== 4) throw WorldRefusal.field("parent_id", "PARENT_MUST_BE_CATEGORY")
        return parent
    }
    const assertCategoryRoom = (guildState: InternalGuildState, parentId: string) => {
        const children = [...guildState.channels.values()].filter((channel) => channel.parent_id === parentId)
        if (children.length >= maxChannelsPerCategory) throw new WorldRefusal(400, "MAX_CATEGORY_CHANNELS")
    }

    /** Store a changed channel. Channels that shared a category's permissions follow the category's new ones */
    const storeChannel = (guildState: InternalGuildState, previous: WireChannel, updated: WireChannel) => {
        guildState.channels.set(updated.id, updated)
        dispatchChannel(guildState, previous, updated)
        const [before, after] = [readWireOverwrites(previous), readWireOverwrites(updated)]
        if (previous.type !== 4 || sameOverwrites(before, after)) return
        for (const child of guildState.channels.values()) {
            if (child.parent_id !== updated.id || !sameOverwrites(readWireOverwrites(child), before)) continue
            const synced = Object.freeze({ ...child, permission_overwrites: Object.freeze(after) })
            guildState.channels.set(synced.id, synced)
            dispatchChannel(guildState, child, synced)
        }
    }

    // Channel create
    add("POST /guilds/:guildId/channels", (request) => {
        const [, , guildId] = request.path.split("/")
        const guildState = guildId ? state.guildStates.get(guildId) : undefined
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const body = isPlainObject(request.body) ? request.body : {}
        const type = typeof body.type === "number" ? body.type : 0
        const parentId = requestId(body.parent_id) ?? null
        const chosen = Array.isArray(body.permission_overwrites) ? body.permission_overwrites : undefined
        // Inside a category, Fluxer checks what the bot may do in that category
        const place = parentId === null ? undefined : guildState.channels.get(parentId)
        const guard = guardWrite({
            request,
            guildState,
            ...(place ? { channel: place } : {}),
            requiredBits: chosen ? Permissions.ManageChannels | Permissions.ManageRoles : Permissions.ManageChannels,
        })
        if (guard.denied) return guard.response
        if (guildState.channels.size >= maxGuildChannels) throw new WorldRefusal(400, "MAX_GUILD_CHANNELS")
        const parent = parentId === null ? undefined : parentCategory(guildState, type, parentId)
        if (parent) assertCategoryRoom(guildState, parent.id)
        const requested = chosen && readOverwrites(guildState, chosen)
        const { permissions } = ctx.actor({ guildState, ...(parent ? { channel: parent } : {}) })
        if (requested?.some((entry) => !hasAllPermissions(permissions, BigInt(entry.allow))))
            throw new WorldRefusal(403, "MISSING_PERMISSIONS")
        const overwrites = requested ?? (parent ? readWireOverwrites(parent) : [])
        const fallbackName = threadOnlyTypes.has(type) ? "forum" : "channel"
        const name = channelName(guildState, type, typeof body.name === "string" ? body.name : fallbackName)
        const baseChannel =
            type === 15 || type === 16
                ? state.fixtures.forumChannel({
                      id: state.fixtures.nextId(),
                      guild_id: guildState.guild.id,
                      type,
                      name,
                      topic: typeof body.topic === "string" ? body.topic : null,
                      position: guildState.channels.size,
                      parent_id: parentId,
                      nsfw: body.nsfw === true,
                      rate_limit_per_user: typeof body.rate_limit_per_user === "number" ? body.rate_limit_per_user : 0,
                      permission_overwrites: Object.freeze(overwrites),
                      ...(typeof body.flags === "number" ? { flags: body.flags } : {}),
                  })
                : state.fixtures.channel({
                      id: state.fixtures.nextId(),
                      guild_id: guildState.guild.id,
                      type,
                      name,
                      topic: typeof body.topic === "string" ? body.topic : null,
                      position: guildState.channels.size,
                      parent_id: parentId,
                      nsfw: body.nsfw === true,
                      rate_limit_per_user: typeof body.rate_limit_per_user === "number" ? body.rate_limit_per_user : 0,
                      permission_overwrites: Object.freeze(overwrites),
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
        dispatchChannel(guildState, undefined, created)
        return answer(request, 200, created, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })

    const applyThreadPatch = (
        prev: WireThread,
        body: Record<string, unknown>,
        tags?: readonly string[],
    ): WireThread => {
        const { name, rate_limit_per_user, auto_archive_duration, invitable, archived, locked, flags } =
            readThreadPatch(body, prev)
        const { thread_metadata: before } = prev
        const moved = archived !== undefined && archived !== before.archived
        return Object.freeze({
            ...prev,
            ...(name === undefined ? {} : { name: normalizeText(name) }),
            ...(rate_limit_per_user === undefined ? {} : { rate_limit_per_user }),
            ...(flags === undefined ? {} : { flags }),
            ...(tags === undefined ? {} : { applied_tags: tags }),
            thread_metadata: Object.freeze({
                ...before,
                ...(archived === undefined ? {} : { archived }),
                ...(locked === undefined ? {} : { locked }),
                ...(auto_archive_duration === undefined ? {} : { auto_archive_duration }),
                ...(invitable === undefined ? {} : { invitable }),
                ...(moved || auto_archive_duration !== undefined ? { archive_timestamp: fixtureTimestamp } : {}),
            }),
        })
    }

    /** Edit a thread. Its owner may rename, archive and lock it, while the rest needs Manage Threads */
    const editThread = (request: TestRequest, loc: Extract<GuildLocation, { kind: "thread" }>) => {
        const body = isPlainObject(request.body) ? request.body : {}
        const { guildState, thread, channel: parent } = loc
        const patch = readThreadPatch(body, thread)
        if (parent && patch.flags !== undefined) assertThreadFlags(patch.flags, parent, thread)
        if (parent && patch.applied_tags && !threadOnlyTypes.has(parent.type))
            throw new WorldRefusal(400, "INVALID_CHANNEL_TYPE")
        const actor = inThread(state, ctx.actor(loc), thread)
        const moderates = patchNeedsModerator(patch, actor)
        assertThreadPatch(patch, actor)
        const violation = ctx.require({
            request,
            ...loc,
            requiredBits: moderates ? Permissions.ViewChannel | Permissions.ManageThreads : Permissions.ViewChannel,
        })
        const tags =
            parent && patch.applied_tags
                ? resolveWorldTags({
                      parent,
                      requested: patch.applied_tags,
                      previous: thread.applied_tags ?? [],
                      actor,
                      editing: true,
                  })
                : undefined
        if (patch.flags !== undefined && pinsPost(patch.flags) && !pinsPost(thread.flags) && patch.archived !== true) {
            const pinned = [...guildState.threads.values()].some(
                (other) => other.parent_id === thread.parent_id && other.id !== thread.id && pinsPost(other.flags),
            )
            if (pinned) throw new WorldRefusal(400, "MAX_PINNED_THREADS_IN_FORUM")
        }
        const updated = applyThreadPatch(thread, body, tags)
        const changes = threadChanges(thread, updated)
        // An edit that changes nothing succeeds without an event or an audit entry
        if (changes.length > 0) {
            guildState.threads.set(updated.id, updated)
            dispatch("THREAD_UPDATE", updated)
            recordAudit(state, guildState, request, {
                actionType: AuditLogActions.ThreadUpdate,
                targetId: updated.id,
                changes,
            })
        }
        if (updated.name !== thread.name)
            postNotice(ctx, findChannelLocation(state, updated.id), {
                channel_id: updated.id,
                type: MessageType.ChannelNameChange,
                content: updated.name,
            })
        return answer(request, 200, updated, violation ? { capabilityViolation: violation } : undefined)
    }

    const threadChanges = (before: WireThread, after: WireThread): WireAuditLogChange[] => {
        const facts = (thread: WireThread): Record<string, unknown> => ({
            name: thread.name,
            archived: thread.thread_metadata.archived,
            locked: thread.thread_metadata.locked,
            auto_archive_duration: thread.thread_metadata.auto_archive_duration,
            rate_limit_per_user: thread.rate_limit_per_user,
            flags: thread.flags,
            invitable: thread.thread_metadata.invitable,
            applied_tags: thread.applied_tags?.join(),
        })
        const [old, next] = [facts(before), facts(after)]
        return Object.keys(next)
            .filter((key) => old[key] !== next[key])
            .map((key) => ({
                key,
                old_value: key === "applied_tags" ? before.applied_tags : old[key],
                new_value: key === "applied_tags" ? after.applied_tags : next[key],
            }))
    }

    const applyChannelPatch = (
        prev: WireChannel,
        body: Record<string, unknown>,
        known: { readonly name: string; readonly overwrites: readonly WirePermissionOverwrite[] | undefined },
    ): WireChannel =>
        Object.freeze({
            ...prev,
            name: known.name,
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
            ...(known.overwrites ? { permission_overwrites: known.overwrites } : {}),
            ...(typeof body.type === "number" ? { type: body.type } : {}),
            ...(body.bitrate !== undefined ? { bitrate: body.bitrate } : {}),
            ...(body.user_limit !== undefined ? { user_limit: body.user_limit } : {}),
            ...(body.url !== undefined ? { url: body.url } : {}),
            ...(typeof body.flags === "number" ? { flags: body.flags } : {}),
        })

    // Channel or thread edit
    add("PATCH /channels/:channelId", (request) => {
        const [, , channelId] = request.path.split("/")
        const loc = ctx.enter(channelId)
        if (!loc || loc.kind === "dm") return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        if (loc.kind === "thread") return editThread(request, loc)
        const body = isPlainObject(request.body) ? request.body : {}
        const { guildState, channel: prev } = loc
        const listed = Array.isArray(body.permission_overwrites) ? body.permission_overwrites : undefined
        const requiredBits = Permissions.ViewChannel | Permissions.ManageChannels
        const guard = guardWrite({
            request,
            guildState,
            channel: prev,
            requiredBits: listed ? requiredBits | Permissions.ManageRoles : requiredBits,
        })
        if (guard.denied) return guard.response
        const name =
            typeof body.name === "string" && body.name !== ""
                ? channelName(guildState, prev.type, body.name)
                : prev.name
        const before = readWireOverwrites(prev)
        const overwrites = listed && readOverwrites(guildState, listed, before)
        const granted = overwrites ? overwriteGrants(before, overwrites, guildState.roles) : 0n
        if (!hasAllPermissions(ctx.actor(loc).permissions, granted)) throw new WorldRefusal(403, "MISSING_PERMISSIONS")
        const parentId = body.parent_id === undefined ? undefined : requestId(body.parent_id)
        if (parentId !== undefined) {
            parentCategory(guildState, prev.type, parentId)
            if (parentId !== prev.parent_id) assertCategoryRoom(guildState, parentId)
        }
        const updated = applyChannelPatch(prev, body, { name, overwrites })
        storeChannel(guildState, prev, updated)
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
        return answer(request, 200, updated, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })

    // Channel or thread delete
    add("DELETE /channels/:channelId", (request) => {
        const [, , channelId] = request.path.split("/")
        const loc = ctx.enter(channelId)
        if (!loc || loc.kind === "dm") return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        if (loc.kind === "thread") {
            refuseSilenced(ctx.actor(loc))
            const violation = ctx.require({ request, ...loc, requiredBits: Permissions.ManageThreads })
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
            const source = state.messages.get(loc.thread.id)
            if (source?.channel_id === loc.thread.parent_id) {
                const freed = Object.freeze({ ...source, flags: source.flags & ~MessageFlags.HasThread })
                state.messages.set(freed.id, freed)
                dispatchMessage(ctx, "MESSAGE_UPDATE", freed, {
                    location: findChannelLocation(state, freed.channel_id),
                })
            }
            return answer(request, 204, undefined, violation ? { capabilityViolation: violation } : undefined)
        }
        const guard = guardWrite({
            request,
            guildState: loc.guildState,
            channel: loc.channel,
            requiredBits: Permissions.ViewChannel | Permissions.ManageChannels,
        })
        if (guard.denied) return guard.response
        loc.guildState.channels.delete(loc.channel.id)
        // Deleting a category keeps its channels and moves them out of it first
        for (const child of loc.guildState.channels.values()) {
            if (child.parent_id !== loc.channel.id) continue
            const freed = Object.freeze({ ...child, parent_id: null })
            loc.guildState.channels.set(freed.id, freed)
            dispatchChannel(loc.guildState, child, freed)
        }
        for (const [threadId, thread] of loc.guildState.threads)
            if (thread.parent_id === loc.channel.id) loc.guildState.threads.delete(threadId)
        for (const [webhookId, webhook] of loc.guildState.webhooks)
            if (webhook.channel_id === loc.channel.id) loc.guildState.webhooks.delete(webhookId)
        if (request.query.delete_messages === "true") {
            for (const message of state.messages.values())
                if (message.channel_id === loc.channel.id) deleteWorldMessage(state, message)
            state.pinsStore.delete(loc.channel.id)
        }
        recordAudit(state, loc.guildState, request, {
            actionType: AuditLogActions.ChannelDelete,
            targetId: loc.channel.id,
            changes: [{ key: "name", old_value: loc.channel.name }],
        })
        dispatchChannel(loc.guildState, loc.channel, undefined)
        return answer(request, 204, undefined, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })

    // Channel permission overwrites PUT / DELETE
    add("PUT /channels/:channelId/permissions/:overwriteId", (request) => {
        const [, , channelId, , overwriteId] = request.path.split("/")
        const loc = guildOf(findChannelLocation(state, channelId ?? ""))
        if (!loc || !overwriteId) return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        const body = isPlainObject(request.body) ? request.body : {}
        const { guildState, channel } = loc
        if (loc.kind !== "channel") throw new WorldRefusal(400, "INVALID_CHANNEL_TYPE")
        // Fluxer does not require seeing the channel here, although it still refuses bits the bot lacks in it
        const guard = guardWrite({ request, guildState, channel, requiredBits: Permissions.ManageRoles })
        if (guard.denied) return guard.response
        const existingOverwrites = readWireOverwrites(loc.channel)
        const previous = existingOverwrites.find((entry) => entry.id === overwriteId)
        const nextEntry = readRequestedOverwrite(
            { id: overwriteId, type: body.type, allow: body.allow, deny: body.deny },
            { guildId: guildState.guild.id, roles: guildState.roles, path: "overwrite_id", existing: previous },
        )
        const granted = overwriteGrants(previous ? [previous] : [], [nextEntry], guildState.roles)
        if (!hasAllPermissions(ctx.actor(loc).permissions, granted)) throw new WorldRefusal(403, "MISSING_PERMISSIONS")
        const nextList = previous
            ? existingOverwrites.map((entry) => (entry.id === overwriteId ? nextEntry : entry))
            : [...existingOverwrites, nextEntry]
        const updated: WireChannel = Object.freeze({
            ...loc.channel,
            permission_overwrites: Object.freeze(nextList),
        })
        storeChannel(loc.guildState, loc.channel, updated)
        recordAudit(state, loc.guildState, request, {
            actionType: previous ? AuditLogActions.ChannelOverwriteUpdate : AuditLogActions.ChannelOverwriteCreate,
            targetId: updated.id,
            options: { id: overwriteId, type: nextEntry.type },
            changes: [
                { key: "allow", ...(previous ? { old_value: previous.allow } : {}), new_value: nextEntry.allow },
                { key: "deny", ...(previous ? { old_value: previous.deny } : {}), new_value: nextEntry.deny },
            ],
        })
        return answer(request, 204, undefined, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })

    add("DELETE /channels/:channelId/permissions/:overwriteId", (request) => {
        const [, , channelId, , overwriteId] = request.path.split("/")
        const loc = guildOf(findChannelLocation(state, channelId ?? ""))
        if (!loc || !overwriteId) return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        if (loc.kind !== "channel") throw new WorldRefusal(400, "INVALID_CHANNEL_TYPE")
        const existingOverwrites = readWireOverwrites(loc.channel)
        const previous = existingOverwrites.find((entry) => entry.id === overwriteId)
        const deniedBits = previous ? parseWorldPermissionBits(previous.deny, 0n) : 0n
        const guard = guardWrite({
            request,
            guildState: loc.guildState,
            channel: loc.channel,
            requiredBits: Permissions.ManageRoles,
            checkExtra: (effective) => deniedBits === 0n || hasAllPermissions(effective, deniedBits),
        })
        if (guard.denied) return guard.response
        const nextList = existingOverwrites.filter((entry) => entry.id !== overwriteId)
        const updated: WireChannel = Object.freeze({
            ...loc.channel,
            permission_overwrites: Object.freeze(nextList),
        })
        storeChannel(loc.guildState, loc.channel, updated)
        recordAudit(state, loc.guildState, request, {
            actionType: AuditLogActions.ChannelOverwriteDelete,
            targetId: updated.id,
            options: { id: overwriteId, type: previous?.type ?? 0 },
        })
        return answer(request, 204, undefined, guard.violation ? { capabilityViolation: guard.violation } : undefined)
    })

    // Thread creation (standalone, forum post, and from message)
    const auditThread = (loc: GuildLocation, request: TestRequest, thread: WireThread) =>
        recordAudit(state, loc.guildState, request, {
            actionType: AuditLogActions.ThreadCreate,
            targetId: thread.id,
            changes: [
                { key: "name", new_value: thread.name },
                { key: "type", new_value: thread.type },
            ],
        })
    const announceThread = (loc: GuildLocation, thread: WireThread) =>
        postNotice(ctx, loc, {
            channel_id: thread.parent_id,
            type: MessageType.ThreadCreated,
            content: thread.name,
            message_reference: { channel_id: thread.id, guild_id: thread.guild_id, type: 0 },
        })
    const enterParent = (request: TestRequest) => {
        const loc = ctx.enter(request.path.split("/")[2])
        if (!loc) throw new WorldRefusal(404, "UNKNOWN_CHANNEL")
        if (loc.kind !== "channel") throw new WorldRefusal(400, "INVALID_CHANNEL_TYPE")
        return loc
    }
    const admitThread = (
        request: TestRequest,
        loc: Extract<GuildLocation, { kind: "channel" }>,
        kind: Parameters<typeof threadCreateBits>[0],
    ) => {
        refuseSilenced(ctx.actor(loc))
        return ctx.require({ request, ...loc, requiredBits: Permissions.ViewChannel | threadCreateBits(kind) })
    }
    // The answer describes the thread itself. The bot's membership arrives with the event and with later reads
    const withoutMember = (thread: WireThread): WireThread => {
        const { member: _, ...answered } = thread
        return Object.freeze(answered)
    }

    const createPost = (request: TestRequest, loc: Extract<GuildLocation, { kind: "channel" }>): TestResponse => {
        const body = isPlainObject(request.body) ? request.body : {}
        if (body.type !== undefined && body.type !== 11) throw new WorldRefusal(400, "INVALID_CHANNEL_TYPE")
        if (!isPlainObject(body.message)) throw WorldRefusal.field("message", "INVALID_FORMAT")
        const actor = ctx.actor(loc)
        refuseSilenced(actor)
        if (!hasAllPermissions(actor.permissions, Permissions.SendMessages))
            throw new WorldRefusal(403, "MISSING_PERMISSIONS")
        const tags = resolveWorldTags({
            parent: loc.channel,
            requested: (Array.isArray(body.applied_tags) ? body.applied_tags : [])
                .map(requestId)
                .filter((id) => id !== undefined),
            previous: [],
            actor,
            editing: false,
        })
        // Fluxer checks the first message in the forum before it creates the post
        const violation = admitSend(ctx, request, { body: body.message, location: loc, starter: true })
        const id = state.fixtures.nextId()
        const starter = { channelId: id, body: body.message, location: loc }
        const parts = readOutgoing(ctx, request, starter)
        const composed = composeMessage(ctx, { ...starter, messageId: id, parts })
        const thread = storeThread(ctx, loc, body, { id, type: 11, tags })
        const location = findChannelLocation(state, thread.id)
        const message = deliverMessage(ctx, composed, { ...starter, location })
        auditThread(loc, request, thread)
        return answer(request, 201, { ...withoutMember(thread), message }, noted(violation))
    }

    add("POST /channels/:channelId/threads", (request) => {
        const loc = enterParent(request)
        if (threadOnlyTypes.has(loc.channel.type)) return createPost(request, loc)
        if (!textThreadParentTypes.has(loc.channel.type)) throw new WorldRefusal(400, "INVALID_CHANNEL_TYPE")
        const body = isPlainObject(request.body) ? request.body : {}
        // A body without a type, such as one meant for a forum, is not a valid text thread
        if (typeof body.type !== "number") throw WorldRefusal.field("type", "INVALID_FORMAT")
        const requested = body.type
        // Every public thread in an announcement channel is an announcement thread, and only text channels hold private ones
        const type = loc.channel.type === 5 && (requested === 10 || requested === 11) ? 10 : requested
        const fits = loc.channel.type === 5 ? type === 10 : type === 11 || type === 12
        if (!fits) throw new WorldRefusal(400, "INVALID_CHANNEL_TYPE")
        const violation = admitThread(request, loc, type === 12 ? "private" : "public")
        const thread = storeThread(ctx, loc, body, {
            id: state.fixtures.nextId(),
            type,
            ...(type === 12 ? { invitable: body.invitable !== false } : {}),
        })
        auditThread(loc, request, thread)
        if (type !== 12) announceThread(loc, thread)
        return answer(request, 201, withoutMember(thread), noted(violation))
    })
    add("POST /channels/:channelId/messages/:messageId/threads", (request) => {
        const loc = enterParent(request)
        if (!textThreadParentTypes.has(loc.channel.type)) throw new WorldRefusal(400, "INVALID_CHANNEL_TYPE")
        const violation = admitThread(request, loc, "fromMessage")
        const source = state.messages.get(request.path.split("/")[4] ?? "")
        if (source?.channel_id !== loc.channel.id) throw new WorldRefusal(404, "UNKNOWN_MESSAGE")
        if (!isWritten(source)) throw new WorldRefusal(400, "CANNOT_MODIFY_SYSTEM_WEBHOOK")
        if ((source.flags & MessageFlags.HasThread) !== 0 || loc.guildState.threads.has(source.id))
            throw new WorldRefusal(400, "THREAD_ALREADY_CREATED_FOR_MESSAGE")
        const body = isPlainObject(request.body) ? request.body : {}
        const thread = storeThread(ctx, loc, body, { id: source.id, type: loc.channel.type === 5 ? 10 : 11 })
        state.startedThreads.add(thread.id)
        auditThread(loc, request, thread)
        const marked = Object.freeze({ ...source, flags: source.flags | MessageFlags.HasThread })
        state.messages.set(marked.id, marked)
        const extras = { thread: withoutMember(thread) }
        dispatchMessage(ctx, "MESSAGE_UPDATE", marked, { location: loc, extras })
        const location = findChannelLocation(state, thread.id)
        const { guild_id: _, ...starter } = threadStarter(state, location)!
        dispatchMessage(ctx, "MESSAGE_CREATE", starter, { location, extras: channelType(location) })
        // Fluxer points out a new thread in the channel only when its message is no longer among the latest five
        const recent = [...state.messages.values()]
            .filter((message) => message.channel_id === loc.channel.id)
            .sort((left, right) => compareSnowflakes(right.id, left.id))
            .slice(0, 5)
        if (!recent.includes(marked)) announceThread(loc, thread)
        return answer(request, 201, withoutMember(thread), noted(violation))
    })
}

interface NewThread {
    readonly id: string
    readonly type: number
    readonly tags?: readonly string[]
    readonly invitable?: boolean
    /** The webhook that starts the thread, which joins it as no member. The bot starts any other thread */
    readonly webhookId?: string
}

/** Store and announce a new thread. Its name and slow mode come from the request body */
function storeThread(
    ctx: RouteContext,
    loc: Extract<GuildLocation, { kind: "channel" }>,
    body: Record<string, unknown>,
    { id, type, tags, invitable, webhookId }: NewThread,
): WireThread {
    const { state } = ctx
    const name = typeof body.name === "string" ? normalizeText(body.name) : ""
    if (name.length < 1 || name.length > 100) throw WorldRefusal.field("name", "STRING_LENGTH_INVALID")
    const { default_thread_rate_limit_per_user: slowmode = 0 } = loc.channel as Partial<WireForumChannel>
    const thread = Object.freeze(
        state.fixtures.thread({
            id,
            guild_id: loc.guildState.guild.id,
            parent_id: loc.channel.id,
            owner_id: webhookId ?? state.botUser.id,
            type,
            name,
            rate_limit_per_user: typeof body.rate_limit_per_user === "number" ? body.rate_limit_per_user : slowmode,
            ...(tags === undefined ? {} : { applied_tags: tags }),
            thread_metadata: Object.freeze({
                archived: false,
                auto_archive_duration:
                    typeof body.auto_archive_duration === "number" ? body.auto_archive_duration : 4320,
                archive_timestamp: fixtureTimestamp,
                locked: false,
                ...(invitable === undefined ? {} : { invitable }),
                create_timestamp: fixtureTimestamp,
            }),
            ...(webhookId === undefined
                ? { member: Object.freeze({ join_timestamp: fixtureTimestamp, flags: 0 }) }
                : { member_count: 0 }),
        }),
    )
    loc.guildState.threads.set(thread.id, thread)
    ctx.dispatch("THREAD_CREATE", { ...thread, newly_created: true })
    return thread
}

type MessageExtras = Pick<WireMessage, "nonce" | "mention_here" | "channel_type" | "thread"> & {
    readonly tts?: boolean
}

/** Dispatch a message event with the community fields the gateway adds, such as the author's membership */
function dispatchMessage(
    ctx: RouteContext,
    type: "MESSAGE_CREATE" | "MESSAGE_UPDATE",
    stored: WireMessage,
    details: { readonly location: ChannelLocation; readonly extras?: MessageExtras },
): void {
    const { location, extras } = details
    const guildState = guildOf(location)?.guildState
    const { user: _, guild_id: __, ...member } = guildState?.members.get(stored.author.id) ?? {}
    ctx.dispatch(type, {
        ...messageEvent(ctx.state, stored),
        ...(guildState ? { guild_id: guildState.guild.id } : {}),
        ...(Object.keys(member).length > 0 ? { member } : {}),
        ...extras,
    })
}

function channelType(location: ChannelLocation): Pick<WireMessage, "channel_type"> {
    if (!location) return {}
    if (location.kind === "dm") return { channel_type: location.dm.type }
    return { channel_type: (location.thread ?? location.channel).type }
}

/** Store and announce a notice Fluxer writes in the bot's name, such as for a pin or a new thread */
function postNotice(
    ctx: RouteContext,
    location: ChannelLocation,
    notice: Pick<WireMessage, "channel_id" | "type"> & Partial<Pick<WireMessage, "content" | "message_reference">>,
): void {
    const { guild_id: _, ...message } = ctx.state.fixtures.message({
        id: ctx.state.fixtures.nextId(),
        author: ctx.state.botUser,
        content: "",
        ...notice,
    })
    const stored = Object.freeze(message)
    ctx.state.messages.set(stored.id, stored)
    dispatchMessage(ctx, "MESSAGE_CREATE", stored, { location, extras: channelType(location) })
}

/** Reopen an archived thread before a message arrives in it, as Fluxer does */
function reopenThread(ctx: RouteContext, location: ChannelLocation): void {
    if (location?.kind !== "thread" || !location.thread.thread_metadata.archived) return
    const { thread, guildState } = location
    const opened: WireThread = Object.freeze({
        ...thread,
        thread_metadata: Object.freeze({
            ...thread.thread_metadata,
            archived: false,
            archive_timestamp: fixtureTimestamp,
        }),
    })
    guildState.threads.set(opened.id, opened)
    ctx.dispatch("THREAD_UPDATE", opened)
}

type MentionFields = Pick<WireMessage, "mentions" | "mention_roles" | "mention_everyone" | "mention_channels">

/** Work out whom a text notifies, from what its author may mention in this channel */
function describeMentions(
    state: WorldState,
    location: ChannelLocation,
    text: {
        readonly content: string
        readonly authorId: string
        readonly allowed: unknown
        readonly repliedUserId?: string | undefined
        readonly canMentionEveryone: boolean
    },
): { readonly fields: MentionFields; readonly everyone: boolean; readonly here: boolean } {
    const target = guildOf(location)
    const participants = location?.kind === "dm" ? [...location.dm.recipients, state.botUser] : []
    const { everyone, here, mentions, mention_roles } = resolveWorldMentions({
        ...text,
        directMessage: location?.kind === "dm" && location.dm.type !== 3,
        users: location?.kind === "dm" ? new Map(participants.map((user) => [user.id, user])) : state.users,
        ...(target ? { roles: target.guildState.roles } : {}),
    })
    const channels = target ? publicChannelMentions(target.guildState, text.content) : []
    return {
        fields: {
            mentions,
            mention_roles,
            mention_everyone: everyone || here,
            ...(channels.length > 0 ? { mention_channels: channels } : {}),
        },
        everyone,
        here,
    }
}

/** Fluxer names a mentioned channel only when everyone in the community can see it */
function publicChannelMentions(guildState: InternalGuildState, content: string) {
    const everyone = {
        ...guildState.initialBotMember,
        user: { ...guildState.initialBotMember.user, id: "0" },
        roles: [],
    }
    return [...readContentMentions(content).channels]
        .map((id) => guildState.channels.get(id))
        .filter((channel) => channel !== undefined)
        .filter((channel) => {
            const { guild, roles } = guildState
            const bits = computeWorldMemberPermissions({ guild, member: everyone, roles, channel })
            return hasAllPermissions(bits, Permissions.ViewChannel)
        })
        .map(({ id, name, type }) => Object.freeze({ id, name, type }))
}

/** Check a send in Fluxer's order: Permissions, a timeout, the channel type, then a locked thread */
function admitSend(
    ctx: RouteContext,
    request: TestRequest,
    input: { readonly body: Record<string, unknown>; readonly location: ChannelLocation; readonly starter?: boolean },
): TestWorldCapabilityViolation | undefined {
    const { body, location, starter = false } = input
    const target = guildOf(location)
    if (!target) return undefined
    let requiredBits = Permissions.ViewChannel | Permissions.SendMessages
    if (Array.isArray(body.embeds) && body.embeds.length > 0) requiredBits |= Permissions.EmbedLinks
    if (body.poll != null) requiredBits |= Permissions.SendPolls
    if (request.files.length > 0) requiredBits |= Permissions.AttachFiles
    const violation = ctx.require({ request, ...target, requiredBits })
    const actor = ctx.actor(target)
    if (actor.timedOut) throw new WorldRefusal(403, "COMMUNICATION_DISABLED")
    if (!starter && !target.thread && !textChannelTypes.has(target.channel?.type ?? 0))
        throw new WorldRefusal(400, "CANNOT_SEND_MESSAGES_IN_NON_TEXT_CHANNEL")
    if (target.thread) assertThreadWrite("send", inThread(ctx.state, actor, target.thread))
    return violation
}

interface OutgoingMessage {
    readonly channelId: string
    readonly body: Record<string, unknown>
    readonly location: ChannelLocation
    /** The webhook behind the message, as its author. The bot sends and edits any other message */
    readonly webhook?: WireUser
}

/** A webhook acts by its token alone. It has no permissions, so a lock on a thread always stops it */
const webhookActor: WorldActor = { permissions: 0n, isOwner: false, timedOut: false }

const readReference = (body: Record<string, unknown>) =>
    isPlainObject(body.message_reference) ? body.message_reference : undefined

/** Read what a send contains. A forward carries a copy instead of its own text, embeds or files */
function readOutgoing(ctx: RouteContext, request: TestRequest, message: OutgoingMessage): MessageParts | undefined {
    const { channelId, body } = message
    const reference = readReference(body)
    if (reference?.type !== 1) return readMessageParts(ctx.state.fixtures, request, { channelId, body })
    if (requestId(reference.channel_id) === undefined || requestId(reference.message_id) === undefined)
        throw WorldRefusal.field("message_reference", "FORWARD_REFERENCE_REQUIRES_CHANNEL_AND_MESSAGE")
    const own = [body.embeds, body.attachments, body.sticker_ids].some((list) => Array.isArray(list) && list.length > 0)
    if (body.content || own || request.files.length > 0)
        throw WorldRefusal.field("message_reference", "FORWARD_MESSAGES_CANNOT_CONTAIN_CONTENT")
    return undefined
}

/**
 * Find the message a reply answers. It must be in the same channel, readable and not a notice. A webhook has no
 * permissions, so it can answer every message there
 */
function replyTarget(ctx: RouteContext, message: OutgoingMessage, reference: Record<string, unknown>): WireMessage {
    const { state, enforcePermissions } = ctx
    const { channelId, location, webhook } = message
    const id = requestId(reference.message_id) ?? ""
    const target = state.messages.get(id)
    if (target?.channel_id !== channelId) {
        if (!webhook && location?.kind === "thread" && id === channelId)
            throw WorldRefusal.field("message_reference", "CANNOT_REPLY_TO_SYSTEM_MESSAGE")
        throw new WorldRefusal(404, "UNKNOWN_MESSAGE")
    }
    if (!botCanRead(state, enforcePermissions && !webhook, location, id)) throw new WorldRefusal(404, "UNKNOWN_MESSAGE")
    if (!isWritten(target)) throw WorldRefusal.field("message_reference", "CANNOT_REPLY_TO_SYSTEM_MESSAGE")
    return target
}

/**
 * Copy the message a forward names, which needs a visible source and the permissions its media need here. A webhook can
 * forward only its own messages, within the channel or thread it writes in
 */
function forwardedCopy(ctx: RouteContext, message: OutgoingMessage, reference: Record<string, unknown>) {
    const { state } = ctx
    const { webhook, channelId, location } = message
    const sourceId = requestId(reference.channel_id)
    const from = webhook ? location : ctx.enter(sourceId)
    const guildId = guildOf(from)?.guildState.guild.id
    if (!webhook && reference.guild_id != null && requestId(reference.guild_id) !== guildId)
        throw WorldRefusal.field("message_reference.guild_id", "GUILD_ID_MUST_MATCH_REFERENCED_MESSAGE")
    const source = state.messages.get(requestId(reference.message_id) ?? "")
    if (!source || source.channel_id !== sourceId) throw new WorldRefusal(404, "UNKNOWN_MESSAGE")
    if (webhook && (sourceId !== channelId || source.webhook_id !== webhook.id))
        throw new WorldRefusal(404, "UNKNOWN_MESSAGE")
    if (source.poll) throw new WorldRefusal(400, "CANNOT_FORWARD_POLL")
    if (source.type === MessageType.ThreadCreated)
        throw WorldRefusal.field("message_reference", "CANNOT_REPLY_TO_SYSTEM_MESSAGE")
    const copy = forwardSnapshot(source, reference, state.fixtures, channelId)
    const target = guildOf(location)
    if (target && !webhook) {
        const { permissions } = ctx.actor(target)
        const media = [
            [copy.embeds, Permissions.EmbedLinks],
            [copy.attachments, Permissions.AttachFiles],
        ] as const
        for (const [list, bit] of media)
            if (Array.isArray(list) && list.length > 0 && !hasAllPermissions(permissions, bit))
                throw new WorldRefusal(403, "MISSING_PERMISSIONS")
    }
    return {
        message_snapshots: Object.freeze([copy]),
        message_reference: Object.freeze({
            channel_id: source.channel_id,
            message_id: source.id,
            ...(guildId === undefined ? {} : { guild_id: guildId }),
            type: 1,
        }),
    }
}

/** Build the message a send stores, together with whether it notifies everyone online */
function composeMessage(
    ctx: RouteContext,
    message: OutgoingMessage & { readonly messageId: string; readonly parts: MessageParts | undefined },
): { readonly stored: WireMessage; readonly here: boolean } {
    const { state } = ctx
    const { body, channelId, location, messageId, parts, webhook } = message
    const target = guildOf(location)
    const reference = readReference(body)
    const replied = parts && reference ? replyTarget(ctx, message, reference) : undefined
    const forward = !parts && reference ? forwardedCopy(ctx, message, reference) : undefined
    if (webhook && target?.thread) assertThreadWrite("send", inThread(state, webhookActor, target.thread))
    const allowed = webhook ? (body.allowed_mentions ?? webhookMentions) : body.allowed_mentions
    const poll = worldPoll(body, target?.channel?.moderators_see_anonymous_votes === true)
    if (body.poll != null && (!poll || (!target && poll.anonymous_voting)))
        throw new WorldRefusal(400, "INVALID_FORM_BODY")
    const content = parts?.content ?? ""
    const { fields, here } = describeMentions(state, location, {
        content,
        authorId: webhook?.id ?? state.botUser.id,
        // Fluxer reads no mention settings on a forward
        allowed: forward ? undefined : allowed,
        repliedUserId: replied && accountOf(replied),
        canMentionEveryone:
            webhook !== undefined ||
            !target ||
            hasAllPermissions(ctx.actor(target).permissions, Permissions.MentionEveryone),
    })
    const { guild_id: _, ...stored } = state.fixtures.message({
        id: messageId,
        channel_id: channelId,
        author: webhook ?? state.botUser,
        ...(webhook ? { webhook_id: webhook.id } : {}),
        type: replied ? MessageType.Reply : MessageType.Default,
        content,
        embeds: parts?.embeds ?? [],
        attachments: parts?.attachments ?? [],
        stickers: sentStickers(body),
        flags: parts?.flags ?? 0,
        ...fields,
        ...(replied
            ? {
                  message_reference: Object.freeze({
                      channel_id: channelId,
                      message_id: replied.id,
                      ...(target ? { guild_id: target.guildState.guild.id } : {}),
                      type: 0,
                  }),
              }
            : {}),
        ...forward,
        ...(poll ? { poll } : {}),
    })
    return { stored: Object.freeze(stored), here }
}

/** Store and announce a sent message, and return the body Fluxer answers with */
function deliverMessage(
    ctx: RouteContext,
    composed: ReturnType<typeof composeMessage>,
    message: OutgoingMessage,
): WireMessage {
    const { state } = ctx
    const { body, location, webhook } = message
    const { stored, here } = composed
    const target = guildOf(location)
    // Without Send TTS Messages, or from a webhook, Fluxer delivers the message as ordinary text
    const tts =
        !webhook &&
        body.tts === true &&
        (!target || hasAllPermissions(ctx.actor(target).permissions, Permissions.SendTtsMessages))
    const nonce = readNonce(body)
    const sent = {
        ...(nonce === undefined ? {} : { nonce }),
        ...(tts ? { tts } : {}),
    }
    reopenThread(ctx, location)
    state.messages.set(stored.id, stored)
    dispatchMessage(ctx, "MESSAGE_CREATE", stored, {
        location,
        extras: { ...channelType(location), ...sent, ...(here ? { mention_here: true } : {}) },
    })
    return webhook ? webhookMessageResponse(state, stored) : messageResponse(state, stored, sent)
}

const readNonce = ({ nonce }: Record<string, unknown>) =>
    typeof nonce === "string" || typeof nonce === "number" ? String(nonce) : undefined

/** The key of a send's nonce, which belongs to its sender */
function nonceKey(ctx: RouteContext, { body, webhook }: OutgoingMessage): string | undefined {
    const nonce = readNonce(body)
    return nonce ? `${webhook?.id ?? ctx.state.botUser.id}:${nonce}` : undefined
}

/**
 * Find the message an earlier send with the same nonce left, which Fluxer returns instead of sending another. A nonce
 * used elsewhere is refused, except that the posts of one forum share it
 */
function earlierSend(ctx: RouteContext, key: string | undefined, channelId: string): WireMessage | undefined {
    const { state } = ctx
    const earlier = key === undefined ? undefined : state.nonces.get(key)
    if (!earlier || earlier.until <= state.now()) return undefined
    const { channel, thread } = guildOf(findChannelLocation(state, earlier.channelId)) ?? {}
    const forumId = threadOnlyTypes.has(channel?.type ?? 0) ? thread?.parent_id : undefined
    if (channelId !== earlier.channelId && channelId !== forumId) throw new WorldRefusal(404, "UNKNOWN_MESSAGE")
    const sent = state.messages.get(earlier.messageId)
    return sent?.channel_id === earlier.channelId ? sent : undefined
}

function keepNonce({ state }: RouteContext, key: string | undefined, sent: WireMessage): void {
    if (key !== undefined)
        state.nonces.set(key, { messageId: sent.id, channelId: sent.channel_id, until: state.now() + nonceLifetimeMs })
}

/**
 * Apply an edit by the message's author. Only the supplied fields change, and only changed text counts as an edit.
 * Fluxer works mentions out again when the request leaves allowed_mentions out, with everything allowed for the bot and
 * only accounts for a webhook, except that a reply which did not notify its target stays quiet
 */
function editOwnMessage(
    ctx: RouteContext,
    previous: WireMessage,
    edit: OutgoingMessage & { readonly parts: MessageParts },
): WireMessage {
    const { state } = ctx
    const { body, location, parts, webhook } = edit
    const target = guildOf(location)
    const permissions = target && !webhook ? ctx.actor(target).permissions : allPermissionBits
    const canEmbed = hasAllPermissions(permissions, Permissions.EmbedLinks)
    // An empty stored text is null on Fluxer, so setting it to an empty string still counts as a change
    const textChanged = parts.content !== undefined && (parts.content || body.content) !== (previous.content || null)
    const content = parts.content ?? previous.content
    const embeds = parts.embeds ?? (parts.content === undefined ? previous.embeds : embedsKeptOnTextChange(previous))
    const next: WireMessage = {
        ...previous,
        content,
        edited_timestamp: textChanged ? fixtureTimestamp : previous.edited_timestamp,
        flags: parts.flags === undefined ? previous.flags : (previous.flags & ~sendableFlags) | parts.flags,
        embeds: canEmbed ? embeds : previous.embeds,
        attachments: parts.attachments ?? previous.attachments,
    }
    if (body.content === undefined && body.allowed_mentions === undefined && body.embeds === undefined)
        return Object.freeze(next)
    const replied = isReply(previous) ? state.messages.get(previous.message_reference?.message_id ?? "") : undefined
    const repliedUserId = replied && accountOf(replied)
    const quietReply =
        repliedUserId !== undefined &&
        repliedUserId !== previous.author.id &&
        !previous.mentions.some((user) => user.id === repliedUserId)
    const unstated = quietReply ? { replied_user: false } : {}
    const chosen = webhook ? (body.allowed_mentions ?? undefined) : body.allowed_mentions
    const fallback = webhook ? { ...webhookMentions, ...unstated } : quietReply ? unstated : undefined
    const { fields, everyone } = describeMentions(state, location, {
        content,
        authorId: previous.author.id,
        allowed: chosen === undefined ? fallback : chosen,
        repliedUserId,
        canMentionEveryone: hasAllPermissions(permissions, Permissions.MentionEveryone),
    })
    const { mention_channels: _, ...rest } = next
    // An edit keeps only an everyone mention. Fluxer does not store a here mention that an edit adds
    return Object.freeze({ ...rest, ...fields, mention_everyone: everyone })
}

/** With Manage Messages, the bot can hide the embeds of another author's message or remove its attachments */
function moderateMessage(
    ctx: RouteContext,
    previous: WireMessage,
    edit: OutgoingMessage & { readonly parts: MessageParts },
): WireMessage {
    const { body, location, parts } = edit
    const target = guildOf(location)
    const flags = typeof body.flags === "number" ? body.flags : undefined
    if (
        !target ||
        (flags === undefined && parts.attachments === undefined) ||
        !hasAllPermissions(ctx.actor(target).permissions, Permissions.ManageMessages)
    )
        throw new WorldRefusal(403, "CANNOT_EDIT_OTHER_USER_MESSAGE")
    const { SuppressEmbeds } = MessageFlags
    const known = new Set((previous.attachments as readonly WireAttachment[]).map((file) => file.id))
    return Object.freeze({
        ...previous,
        ...(flags === undefined
            ? {}
            : {
                  flags:
                      (flags & SuppressEmbeds) === 0
                          ? previous.flags & ~SuppressEmbeds
                          : previous.flags | SuppressEmbeds,
              }),
        ...(parts.attachments === undefined
            ? {}
            : { attachments: (parts.attachments as readonly WireAttachment[]).filter((file) => known.has(file.id)) }),
    })
}

const isEmptyMessage = (message: WireMessage): boolean =>
    !message.content && [message.embeds, message.attachments, message.stickers].every((items) => !items?.length)

/** Check, store and announce an edit. Notices, polls and forwards refuse one, whoever wrote them */
function storeEdit(
    ctx: RouteContext,
    request: TestRequest,
    previous: WireMessage,
    edit: OutgoingMessage & { readonly own: boolean },
): WireMessage {
    const { state } = ctx
    if (!isWritten(previous)) throw new WorldRefusal(400, "CANNOT_MODIFY_SYSTEM_WEBHOOK")
    if (previous.poll) throw new WorldRefusal(400, "CANNOT_EDIT_POLL_MESSAGE")
    const parts = readMessageParts(state.fixtures, request, { ...edit, previous })
    if (edit.own && previous.message_snapshots)
        throw WorldRefusal.field("message", "MESSAGES_WITH_SNAPSHOTS_CANNOT_BE_EDITED")
    const stored = (edit.own ? editOwnMessage : moderateMessage)(ctx, previous, { ...edit, parts })
    // An edit that touches the text, embeds or files must leave something. A moderator changes only the files
    // (MessagePersistenceService.ts:755-758 and MessageProcessingService.ts:293-299 at 9309afd1)
    const { content, embeds } = edit.body
    const editsBody = parts.attachments !== undefined || (edit.own && (content !== undefined || embeds !== undefined))
    if (editsBody && !stored.message_snapshots && isEmptyMessage(stored))
        throw new WorldRefusal(400, "CANNOT_SEND_EMPTY_MESSAGE")
    state.messages.set(stored.id, stored)
    dispatchMessage(ctx, "MESSAGE_UPDATE", stored, { location: edit.location })
    return stored
}

const guildFields = (location: ChannelLocation) => {
    const target = guildOf(location)
    return target ? { guild_id: target.guildState.guild.id } : {}
}

function announcePins({ state, dispatch }: RouteContext, location: ChannelLocation, channelId: string): void {
    let last: string | null | undefined
    if (location?.kind === "channel") last = location.guildState.channels.get(location.channel.id)?.last_pin_timestamp
    else if (location?.kind === "thread") last = location.guildState.threads.get(location.thread.id)?.last_pin_timestamp
    else if (location) last = state.dmPins.get(location.dm.id)
    dispatch("CHANNEL_PINS_UPDATE", {
        channel_id: channelId,
        ...guildFields(location),
        last_pin_timestamp: last ?? null,
    })
}

/** Delete one message and announce it. The event names the account that wrote it, which a webhook message lacks */
function removeMessage(ctx: RouteContext, location: ChannelLocation, message: WireMessage): void {
    const { state } = ctx
    const pinned = message.pinned || state.pinsStore.get(message.channel_id)?.has(message.id) === true
    deleteWorldMessage(state, message)
    const authorId = accountOf(message)
    const { user: _, guild_id: __, ...member } = guildOf(location)?.guildState.members.get(authorId ?? "") ?? {}
    ctx.dispatch("MESSAGE_DELETE", {
        id: message.id,
        channel_id: message.channel_id,
        content: message.content,
        ...(authorId === undefined ? {} : { author_id: authorId }),
        ...guildFields(location),
        ...(Object.keys(member).length > 0 ? { member } : {}),
    })
    if (pinned) announcePins(ctx, location, message.channel_id)
}

/**
 * Learn from an event that a test delivers itself. Fluxer only sends events about things that exist, so a bot can answer
 * an emitted message, react to it or ban an account that just joined. Payloads that a test leaves incomplete on purpose
 * teach the world nothing. A caller can wrap a world, so this uses the world's own members wherever they suffice
 */
export function observeDeliveredEvent(world: TestWorld, type: string, payload: unknown): void {
    if (!isPlainObject(payload)) return
    const learnMessage = (fields: Record<string, unknown>) => {
        const message = world.fixtures.message(fields)
        const { guild_id: _, ...direct } = message
        const stored = Object.freeze(fields.guild_id === undefined ? direct : message)
        world.messages.set(stored.id, stored)
        learnAuthor(world.users, stored)
    }
    if (type === "MESSAGE_CREATE") {
        const { id, channel_id: channelId, author, content } = payload
        if (
            requestId(id) !== undefined &&
            requestId(channelId) !== undefined &&
            isPlainObject(author) &&
            requestId(author.id) !== undefined &&
            typeof content === "string"
        )
            learnMessage(payload)
    } else if (type.startsWith("MESSAGE_REACTION_")) {
        // The reaction shows that its message exists. Its text and author stay unknown
        const id = requestId(payload.message_id)
        const channelId = requestId(payload.channel_id)
        if (id === undefined || channelId === undefined) return
        if (!world.messages.has(id))
            learnMessage({ id, channel_id: channelId, guild_id: payload.guild_id, content: "" })
        const keyOf = (emoji: unknown) =>
            isPlainObject(emoji) && typeof emoji.name === "string"
                ? reactionWireKey({ name: emoji.name, id: requestId(emoji.id) ?? null })
                : undefined
        if (type === "MESSAGE_REACTION_REMOVE_ALL") world.clearReactions(id)
        else if (type === "MESSAGE_REACTION_REMOVE_EMOJI") {
            const key = keyOf(payload.emoji)
            if (key !== undefined) world.clearReactions(id, key)
        } else {
            const batch = type === "MESSAGE_REACTION_ADD_MANY" ? payload.reactions : [payload]
            for (const entry of Array.isArray(batch) ? batch : []) {
                if (!isPlainObject(entry)) continue
                const key = keyOf(entry.emoji)
                const userId = requestId(entry.user_id)
                if (key === undefined || userId === undefined) continue
                if (type === "MESSAGE_REACTION_REMOVE") world.recordReaction(id, key, userId, "remove")
                // A test that seeds a total writes it as Fluxer reports it after the event, so the event adds nothing
                else if (!world.messages.get(id)?.reactions?.some((seeded) => reactionWireKey(seeded.emoji) === key))
                    world.recordReaction(id, key, userId, "add")
            }
        }
    } else if (type === "GUILD_MEMBER_ADD") {
        if (!isPlainObject(payload.user) || requestId(payload.user.id) === undefined) return
        const member = world.fixtures.member(payload)
        if (!world.users.has(member.user.id)) world.users.set(member.user.id, member.user)
        const members = worldStates.get(world)?.guildStates.get(member.guild_id ?? "")?.members
        if (members && !members.has(member.user.id)) members.set(member.user.id, member)
    }
}

/**
 * Complete a message a persona types: Its mentions, using the persona's own permissions, and the target of a reply.
 * Fields the test sets itself stay as given
 */
export function describePersonaMessage(world: TestWorld, message: WireMessage): Partial<WireMessage> {
    const state = worldStates.get(world)
    if (!state) return {}
    const location = findChannelLocation(state, message.channel_id)
    const target = guildOf(location)
    const replied = isReply(message) ? state.messages.get(message.message_reference?.message_id ?? "") : undefined
    const permissions = target
        ? memberPermissions(target.guildState, message.author.id, target.channel, target.thread)
        : allPermissionBits
    const { fields, here } = describeMentions(state, location, {
        content: message.content,
        authorId: message.author.id,
        allowed: message.webhook_id == null ? undefined : webhookMentions,
        repliedUserId: replied && accountOf(replied),
        canMentionEveryone: hasAllPermissions(permissions, Permissions.MentionEveryone),
    })
    return {
        ...fields,
        ...(here ? { mention_here: true } : {}),
        ...(isReply(message)
            ? {
                  type: MessageType.Reply,
                  referenced_message: replied ? messageBody(state, replied) : null,
              }
            : {}),
    }
}

function installMessagePinAndReactionRoutes(ctx: RouteContext, statefulMessages: boolean): void {
    const { state, answer, notFound, dispatch } = ctx
    type ChannelHandler = (request: TestRequest, path: readonly string[], location: ChannelLocation) => TestResponse
    // A deleted channel can retain history. Check access before any message operation can see that history
    const add = (matcher: string, handler: ChannelHandler) => {
        ctx.add(matcher, (request) => {
            const path = request.path.split("/")
            return handler(request, path, ctx.enter(path[2]))
        })
    }
    const unknownMessage = () => new WorldRefusal(404, "UNKNOWN_MESSAGE")
    const canRead = (location: ChannelLocation, id: string) => botCanRead(state, ctx.enforcePermissions, location, id)
    const findMessage = (channelId: string | undefined, id: string | undefined) => {
        const message = id === undefined ? undefined : state.messages.get(id)
        return message?.channel_id === channelId ? message : undefined
    }
    // When the test answers sends itself, the world never learns what was sent and cannot call a message unknown
    const targetMessage = (channelId: string | undefined, id: string | undefined) =>
        findMessage(channelId, id) ??
        (statefulMessages || !id || state.messages.has(id)
            ? undefined
            : state.fixtures.message({ id, guild_id: undefined, channel_id: channelId, author: state.botUser }))
    const assertText = (location: ChannelLocation) => {
        const target = guildOf(location)
        if (target && !target.thread && !textChannelTypes.has(target.channel?.type ?? 0))
            throw new WorldRefusal(400, "CANNOT_SEND_MESSAGES_IN_NON_TEXT_CHANNEL")
    }
    const assertInteraction = (location: ChannelLocation, action: "react" | "pin", ignoreTimeout = false) => {
        const target = guildOf(location)
        if (!target?.thread) return
        const actor = inThread(state, ctx.actor(target), target.thread)
        assertThreadWrite(action, ignoreTimeout ? ignoringTimeout(actor) : actor)
    }

    // Message reads
    add("GET /channels/:channelId/messages", (request, path, location) => {
        const [, , channelId] = path
        if (!channelId || !location) return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        const page = queryChannelMessages(state, request, channelId, location)
        return answer(
            request,
            200,
            page.filter((message) => canRead(location, message.id)).map((message) => messageResponse(state, message)),
        )
    })
    add("GET /channels/:channelId/messages/:messageId", (request, path, location) => {
        const [, , channelId, , messageId] = path
        const message =
            findMessage(channelId, messageId) ?? (messageId === channelId ? threadStarter(state, location) : undefined)
        if (!message || !canRead(location, message.id)) throw unknownMessage()
        return answer(request, 200, messageResponse(state, message))
    })

    // Single message delete
    add("DELETE /channels/:channelId/messages/:messageId", (request, path, location) => {
        const [, , channelId, , messageId] = path
        const message = targetMessage(channelId, messageId)
        const target = guildOf(location)
        if (!message) {
            if (messageId === channelId && threadStarter(state, location))
                throw new WorldRefusal(403, "MISSING_PERMISSIONS")
            throw unknownMessage()
        }
        const own = message.author.id === state.botUser.id
        if (ctx.enforcePermissions && (!isDeletable(message) || (!target && !own)))
            throw new WorldRefusal(403, "MISSING_PERMISSIONS")
        const violation =
            target &&
            ctx.require({
                request,
                ...target,
                requiredBits: own ? Permissions.ViewChannel : Permissions.ViewChannel | Permissions.ManageMessages,
            })
        removeMessage(ctx, location, message)
        if (target)
            recordAudit(state, target.guildState, request, {
                actionType: AuditLogActions.MessageDelete,
                targetId: message.id,
                options: { channel_id: message.channel_id },
            })
        return answer(request, 204, undefined, { deletedMessageId: message.id, ...noted(violation) })
    })

    // Bulk message delete
    add("POST /channels/:channelId/messages/bulk-delete", (request, path, location) => {
        const [, , channelId] = path
        const body = isPlainObject(request.body) ? request.body : {}
        const ids = (Array.isArray(body.message_ids) ? body.message_ids : [])
            .map(requestId)
            .filter((id) => id !== undefined)
        if (ids.length === 0) throw WorldRefusal.field("message_ids", "MESSAGE_IDS_CANNOT_BE_EMPTY")
        if (ids.length > 100) throw WorldRefusal.field("message_ids", "CANNOT_DELETE_MORE_THAN_100_MESSAGES")
        if (!location) return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        const target = guildOf(location)
        if (!target) throw new WorldRefusal(400, "CANNOT_EXECUTE_ON_DM")
        const violation = ctx.require({
            request,
            ...target,
            requiredBits: Permissions.ViewChannel | Permissions.ManageMessages,
        })
        const existing = ids.map((id) => targetMessage(channelId, id)).filter((message) => message !== undefined)
        // With nothing left to delete, Fluxer succeeds without an event or an audit entry
        if (existing.length === 0) return answer(request, 204, undefined, noted(violation))
        for (const message of existing) deleteWorldMessage(state, message)
        dispatch("MESSAGE_DELETE_BULK", {
            // Outside threads, Fluxer repeats every requested ID, including those already gone
            ids: target.thread ? existing.map((message) => message.id) : ids,
            channel_id: channelId!,
            ...guildFields(location),
        })
        recordAudit(state, target.guildState, request, {
            actionType: AuditLogActions.MessageBulkDelete,
            targetId: null,
            options: { channel_id: channelId!, count: existing.length },
        })
        return answer(request, 204, undefined, noted(violation))
    })

    // Pins (supports both Fluxer's GET /channels/:id/messages/pins and GET /channels/:id/pins)
    const handleGetPins: ChannelHandler = (request, path, location) => {
        const [, , channelId] = path
        if (!channelId || !location) return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        if (location.kind === "channel" && threadOnlyTypes.has(location.channel.type))
            throw new WorldRefusal(400, "INVALID_CHANNEL_TYPE")
        assertText(location)
        return answer(
            request,
            200,
            queryChannelPins(state, request, channelId, (id) => canRead(location, id)),
        )
    }
    add("GET /channels/:channelId/messages/pins", handleGetPins)
    add("GET /channels/:channelId/pins", handleGetPins)

    const changePin = (pinning: boolean): ChannelHandler => {
        return (request, path, location) => {
            const [, , channelId, , messageId] = path
            if (!location) return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
            const target = guildOf(location)
            const requiredBits = Permissions.ViewChannel | Permissions.PinMessages
            const violation = target && ctx.require({ request, ...target, requiredBits })
            assertText(location)
            assertInteraction(location, "pin")
            const message = findMessage(channelId, messageId)
            if (!message) throw unknownMessage()
            if (!isWritten(message)) throw new WorldRefusal(400, "CANNOT_MODIFY_SYSTEM_WEBHOOK")
            const pins = state.pinsStore.get(message.channel_id) ?? new Map<string, string>()
            // Repeating a pin or an unpin succeeds without an event, a notice or an audit entry
            if (pinning === (message.pinned || pins.has(message.id)))
                return answer(request, 204, undefined, noted(violation))
            state.pinsStore.set(message.channel_id, pins)
            const updated = Object.freeze({ ...message, pinned: pinning })
            state.messages.set(message.id, updated)
            if (pinning) {
                const last_pin_timestamp = new Date(fixtureEpochMs + ++state.pinSequence * 1_000).toISOString()
                pins.set(message.id, last_pin_timestamp)
                if (location.kind === "channel")
                    location.guildState.channels.set(
                        location.channel.id,
                        Object.freeze({ ...location.channel, last_pin_timestamp }),
                    )
                else if (location.kind === "thread")
                    location.guildState.threads.set(
                        location.thread.id,
                        Object.freeze({ ...location.thread, last_pin_timestamp }),
                    )
                else state.dmPins.set(location.dm.id, last_pin_timestamp)
            } else pins.delete(message.id)
            announcePins(ctx, location, message.channel_id)
            if (pinning)
                postNotice(ctx, location, {
                    channel_id: message.channel_id,
                    type: MessageType.ChannelPinnedMessage,
                    message_reference: { channel_id: message.channel_id, message_id: message.id, type: 0 },
                })
            dispatchMessage(ctx, "MESSAGE_UPDATE", updated, { location })
            if (target)
                recordAudit(state, target.guildState, request, {
                    actionType: pinning ? AuditLogActions.MessagePin : AuditLogActions.MessageUnpin,
                    targetId: message.id,
                    options: { channel_id: message.channel_id, message_id: message.id },
                })
            return answer(request, 204, undefined, noted(violation))
        }
    }
    add("PUT /channels/:channelId/pins/:messageId", changePin(true))
    add("DELETE /channels/:channelId/pins/:messageId", changePin(false))

    // Reactions
    // Fluxer identifies a custom emoji by its ID, so another spelling of the name reaches the same reaction
    const readEmoji = (raw: string | undefined, messageId: string) => {
        const key = reactionKey(state.reactionStore.get(messageId), safeDecodeUriSegment(raw ?? ""))
        return parseTestReactionEmoji(key) ?? { key, wire: { name: key } }
    }
    add("PUT /channels/:channelId/messages/:messageId/reactions/:emoji/@me", (request, path, location) => {
        const [, , channelId, , messageId = "", , rawEmoji] = path
        const target = guildOf(location)
        assertText(location)
        assertInteraction(location, "react")
        if (target && ctx.actor(target).timedOut) throw new WorldRefusal(403, "COMMUNICATION_DISABLED")
        const message = targetMessage(channelId, messageId)
        if (!message || !canRead(location, messageId)) throw unknownMessage()
        const emoji = readEmoji(rawEmoji, messageId)
        const groups = state.reactionStore.get(messageId)
        const joining =
            (groups?.get(emoji.key)?.size ?? 0) > 0 ||
            message.reactions?.some((entry) => reactionWireKey(entry.emoji) === emoji.key) === true
        // Only the first reaction with an emoji needs Add Reactions. Anyone who can read may join it
        const violation =
            target &&
            ctx.require({
                request,
                ...target,
                requiredBits: joining ? Permissions.ViewChannel : Permissions.ViewChannel | Permissions.AddReactions,
            })
        if (!joining && emoji.wire.id === undefined && !looksLikeEmoji(emoji.key))
            throw WorldRefusal.field("emoji", "NOT_A_VALID_UNICODE_EMOJI")
        if (!joining && (groups?.size ?? 0) >= maxReactionsPerMessage) throw new WorldRefusal(400, "MAX_REACTIONS")
        if (state.recordReaction(messageId, emoji.key, state.botUser.id, "add"))
            dispatch("MESSAGE_REACTION_ADD", {
                user_id: state.botUser.id,
                channel_id: channelId!,
                message_id: messageId,
                emoji: emoji.wire,
                ...guildFields(location),
                ...(target ? { member: currentBotMember(state, target.guildState) } : {}),
            })
        return answer(request, 204, undefined, noted(violation))
    })

    /**
     * Check a reaction removal. A message that is already gone has nothing to remove, so Fluxer succeeds quietly.
     * Returns undefined for that case
     */
    const admitRemoval = (
        request: TestRequest,
        location: ChannelLocation,
        removal: { readonly channelId: string | undefined; readonly messageId: string; readonly own: boolean },
    ) => {
        const { channelId, messageId, own } = removal
        assertText(location)
        assertInteraction(location, "react", true)
        if (!canRead(location, messageId)) throw unknownMessage()
        const message = targetMessage(channelId, messageId)
        if (!message) return undefined
        const target = guildOf(location)
        if (location && !target && !own) throw new WorldRefusal(403, "MISSING_PERMISSIONS")
        const requiredBits = own ? Permissions.ViewChannel : Permissions.ViewChannel | Permissions.ManageMessages
        const violation = target && ctx.require({ request, ...target, requiredBits })
        return { message, extras: noted(violation) }
    }
    const reactionEvent = (location: ChannelLocation, message: WireMessage) => ({
        channel_id: message.channel_id,
        message_id: message.id,
        ...guildFields(location),
    })
    add("DELETE /channels/:channelId/messages/:messageId/reactions/:emoji/:userId", (request, path, location) => {
        const [, , channelId, , messageId = "", , rawEmoji, userId] = path
        const actorId = userId === "@me" ? state.botUser.id : userId!
        const own = actorId === state.botUser.id
        const admitted = admitRemoval(request, location, { channelId, messageId, own })
        if (!admitted) return answer(request, 204)
        const emoji = readEmoji(rawEmoji, messageId)
        if (state.recordReaction(messageId, emoji.key, actorId, "remove")) {
            const member = guildOf(location)?.guildState.members.get(actorId)
            dispatch("MESSAGE_REACTION_REMOVE", {
                user_id: actorId,
                ...reactionEvent(location, admitted.message),
                emoji: emoji.wire,
                ...(member ? { member } : {}),
            })
        }
        return answer(request, 204, undefined, admitted.extras)
    })
    add("DELETE /channels/:channelId/messages/:messageId/reactions/:emoji", (request, path, location) => {
        const [, , channelId, , messageId = "", , rawEmoji] = path
        const admitted = admitRemoval(request, location, { channelId, messageId, own: false })
        if (!admitted) return answer(request, 204)
        const { message } = admitted
        const emoji = readEmoji(rawEmoji, messageId)
        const seeded = message.reactions?.filter((entry) => reactionWireKey(entry.emoji) !== emoji.key)
        const known =
            state.reactionStore.get(messageId)?.has(emoji.key) === true || seeded?.length !== message.reactions?.length
        state.clearReactions(messageId, emoji.key)
        if (seeded) state.messages.set(messageId, Object.freeze({ ...message, reactions: Object.freeze(seeded) }))
        // Fluxer announces a cleared Unicode emoji even when nobody had used it
        if (known || emoji.wire.id === undefined)
            dispatch("MESSAGE_REACTION_REMOVE_EMOJI", { ...reactionEvent(location, message), emoji: emoji.wire })
        return answer(request, 204, undefined, admitted.extras)
    })
    add("DELETE /channels/:channelId/messages/:messageId/reactions", (request, path, location) => {
        const [, , channelId, , messageId = ""] = path
        const admitted = admitRemoval(request, location, { channelId, messageId, own: false })
        if (!admitted) return answer(request, 204)
        state.clearReactions(messageId)
        const { reactions: _, ...message } = admitted.message
        if (state.messages.has(messageId)) state.messages.set(messageId, Object.freeze(message))
        dispatch("MESSAGE_REACTION_REMOVE_ALL", reactionEvent(location, message))
        return answer(request, 204, undefined, admitted.extras)
    })
    add("GET /channels/:channelId/messages/:messageId/reactions/:emoji/users", (request, path, location) => {
        const [, , channelId, , messageId = "", , rawEmoji] = path
        assertText(location)
        if (!canRead(location, messageId) || !targetMessage(channelId, messageId)) throw unknownMessage()
        const emoji = readEmoji(rawEmoji, messageId)
        return answer(request, 200, queryUsers(state, request, state.reactionStore.get(messageId)?.get(emoji.key)))
    })

    // The test control models a human voter. REST requests still authenticate as the bot
    add("PUT /channels/:channelId/polls/:messageId/answers/@me", (request) =>
        answer(request, 403, { code: "BOTS_CANNOT_VOTE", message: "Bots cannot vote" }),
    )

    // Stateful message create & edit
    if (!statefulMessages) return
    add("GET /channels/:channelId/polls/:messageId/answers/:answerId", (request, path, location) => {
        const [, , channelId, , id, , answerId] = path
        const message = findMessage(channelId, id)
        if (!message || !canRead(location, message.id)) throw unknownMessage()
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
        const message = findMessage(channelId, id)
        if (!message || !canRead(location, message.id)) throw unknownMessage()
        if (!message.poll) return answer(request, 400, { code: "NOT_A_POLL_MESSAGE" })
        if (message.author.id !== state.botUser.id) return answer(request, 403, { code: "CANNOT_END_OTHER_USERS_POLL" })
        if (pollClosed(message.poll)) return answer(request, 400, { code: "POLL_EXPIRED" })
        const results = pollResults(state, message.id, message.poll, true)
        const updated = Object.freeze({
            ...message,
            poll: Object.freeze({ ...message.poll, expiry: fixtureTimestamp, results }),
        })
        state.messages.set(message.id, updated)
        if (message.poll.anonymous_voting && !message.poll.moderators_see_votes) state.pollVotes.delete(message.id)
        dispatchMessage(ctx, "MESSAGE_UPDATE", updated, { location })
        return answer(request, 200, messageResponse(state, updated))
    })
    add("POST /channels/:channelId/messages", (request, path, location) => {
        const [, , channelId = ""] = path
        const body = isPlainObject(request.body) ? request.body : {}
        const violation = admitSend(ctx, request, { body, location })
        const outgoing = { channelId, body, location }
        const parts = readOutgoing(ctx, request, outgoing)
        const nonce = nonceKey(ctx, outgoing)
        const sent = earlierSend(ctx, nonce, channelId)
        if (sent) {
            const response = messageResponse(state, sent, { nonce: readNonce(body) ?? null })
            return answer(request, 200, response, { sentMessage: response, ...noted(violation) })
        }
        const messageId = state.fixtures.nextId()
        const message = deliverMessage(ctx, composeMessage(ctx, { ...outgoing, messageId, parts }), outgoing)
        keepNonce(ctx, nonce, message)
        return answer(request, 200, message, { sentMessage: message, ...noted(violation) })
    })

    add("PATCH /channels/:channelId/messages/:messageId", (request, path, location) => {
        const [, , channelId = "", , messageId] = path
        const body = isPlainObject(request.body) ? request.body : {}
        const target = guildOf(location)
        let requiredBits = Permissions.ViewChannel
        if (Array.isArray(body.embeds) && body.embeds.length > 0) requiredBits |= Permissions.EmbedLinks
        if (request.files.length > 0) requiredBits |= Permissions.AttachFiles
        const previous = findMessage(channelId, messageId)
        // A permissive world also lets the bot rewrite other authors, which Fluxer never does
        const own = !ctx.enforcePermissions || previous?.author.id === state.botUser.id
        const violation = target && ctx.require({ request, ...target, requiredBits })
        if (!previous) throw unknownMessage()
        if (target) {
            const actor = ctx.actor(target)
            if (own && actor.timedOut) throw new WorldRefusal(403, "COMMUNICATION_DISABLED")
            if (target.thread) {
                const threadActor = inThread(state, actor, target.thread)
                assertThreadWrite("edit", own ? threadActor : ignoringTimeout(threadActor))
            }
        }
        const stored = storeEdit(ctx, request, previous, { channelId, body, location, own })
        const message = messageResponse(state, stored)
        // Fluxer reads the edited message back with the bot's history access after saving it
        if (!canRead(location, stored.id)) throw unknownMessage()
        return answer(request, 200, message, { editedMessage: message, ...noted(violation) })
    })
}

/** Channels a webhook can belong to: Every channel with messages of its own, and forum and media channels */
const canHoldWebhooks = (channel: WireChannel) =>
    textChannelTypes.has(channel.type) || threadOnlyTypes.has(channel.type)

/**
 * Webhook routes, following the order of the checks in fluxer_api/src/api/webhook/{WebhookController,WebhookService}.ts
 * at dceea4e2. The bot manages webhooks with its own permissions, while a webhook's token needs none and stays out of
 * the audit log. Webhook messages go through the same steps as the bot's
 */
function installWebhookRoutes(ctx: RouteContext): void {
    const { state, answer, notFound, add } = ctx
    const manageBits = Permissions.ViewChannel | Permissions.ManageWebhooks
    const unknownWebhook = () => new WorldRefusal(404, "UNKNOWN_WEBHOOK")
    const unknownChannel = () => new WorldRefusal(404, "UNKNOWN_CHANNEL")
    const bodyOf = ({ body }: TestRequest) => (isPlainObject(body) ? body : {})

    const canManage = (guildState: InternalGuildState, channelId: string) => {
        const channel = guildState.channels.get(channelId)
        if (!ctx.enforcePermissions) return true
        return channel !== undefined && hasAllPermissions(ctx.actor({ guildState, channel }).permissions, manageBits)
    }
    const enterChannel = (channelId: string | undefined) => {
        const loc = ctx.enter(channelId)
        if (loc?.kind !== "channel" || !canHoldWebhooks(loc.channel)) throw unknownChannel()
        return loc
    }
    const findWebhook = (request: TestRequest) => {
        const id = request.path.split("/")[2] ?? ""
        for (const guildState of state.guildStates.values()) {
            const webhook = guildState.webhooks.get(id)
            if (webhook) return { guildState, webhook }
        }
        throw unknownWebhook()
    }
    /** Find a webhook for the bot, which needs to see its channel and manage webhooks there */
    const openAsBot = (request: TestRequest) => {
        const { guildState, webhook } = findWebhook(request)
        const channel = guildState.channels.get(webhook.channel_id)
        const violation =
            request.method === "GET"
                ? undefined
                : ctx.require({ request, guildState, channel, requiredBits: manageBits })
        if (!canManage(guildState, webhook.channel_id)) throw new WorldRefusal(403, "MISSING_PERMISSIONS")
        return { guildState, webhook, violation }
    }
    /** Find a webhook by its token. A wrong token and a webhook without one look like an unknown webhook */
    const openByToken = (request: TestRequest) => {
        const found = findWebhook(request)
        if (!isIncoming(found.webhook) || !carriesToken(request, found.webhook)) throw unknownWebhook()
        return found
    }
    const assertRoom = (guildState: InternalGuildState, channelId: string, creating: boolean) => {
        const refuse = (code: string, field: string, limit: number) => {
            const refusal = new WorldRefusal(400, code)
            refusal.limit = { [field]: limit }
            throw refusal
        }
        if (creating && guildState.webhooks.size >= maxGuildWebhooks)
            refuse("MAX_WEBHOOKS_PER_GUILD", "max_webhooks_per_guild", maxGuildWebhooks)
        const inChannel = [...guildState.webhooks.values()].filter((webhook) => webhook.channel_id === channelId)
        if (inChannel.length >= maxChannelWebhooks)
            refuse("MAX_WEBHOOKS_PER_CHANNEL", "max_webhooks_per_channel", maxChannelWebhooks)
    }

    /** Store, move or delete a webhook. The event only names each channel whose webhooks changed */
    const store = (guildState: InternalGuildState, before: WireWebhook | undefined, after: WireWebhook | undefined) => {
        if (after) guildState.webhooks.set(after.id, after)
        else if (before) guildState.webhooks.delete(before.id)
        for (const channel_id of new Set([before, after].flatMap((webhook) => (webhook ? [webhook.channel_id] : []))))
            ctx.dispatch("WEBHOOKS_UPDATE", { guild_id: guildState.guild.id, channel_id })
    }
    const audit = (request: TestRequest, guildState: InternalGuildState, before?: WireWebhook, after?: WireWebhook) => {
        const { id, channel_id, type } = (after ?? before)!
        const changes = webhookChanges(before, after)
        const [created, deleted] = [AuditLogActions.WebhookCreate, AuditLogActions.WebhookDelete]
        // Fluxer leaves an update that changed nothing out of the audit log
        if (changes.length > 0)
            recordAudit(state, guildState, request, {
                actionType: !before ? created : !after ? deleted : AuditLogActions.WebhookUpdate,
                targetId: id,
                options: { channel_id, type },
                changes,
            })
    }
    /** Read an edit before anything looks at the webhook, as Fluxer does. Omitted fields stay as they are */
    const readChanges = (body: Record<string, unknown>) => ({
        ...(body.name === undefined ? {} : { name: readWebhookName(body.name, "name") }),
        ...(body.avatar === undefined ? {} : { avatar: readWebhookAvatar(body.avatar) }),
    })
    const oldestFirst = (webhooks: WireWebhook[]) =>
        webhooks.sort((left, right) => compareSnowflakes(left.id, right.id)).map(webhookResponse)

    add("GET /guilds/:guildId/webhooks", (request) => {
        const guildState = state.guildStates.get(request.path.split("/")[2] ?? "")
        if (!guildState) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const denied = ctx.guardRead({ request, guildState, requiredBits: Permissions.ManageWebhooks })
        if (denied) return denied
        const shown = [...guildState.webhooks.values()].filter((webhook) => canManage(guildState, webhook.channel_id))
        return answer(request, 200, oldestFirst(shown))
    })
    add("GET /channels/:channelId/webhooks", (request) => {
        const { guildState, channel } = enterChannel(request.path.split("/")[2])
        if (!canManage(guildState, channel.id)) throw new WorldRefusal(403, "MISSING_PERMISSIONS")
        const shown = [...guildState.webhooks.values()].filter((webhook) => webhook.channel_id === channel.id)
        return answer(request, 200, oldestFirst(shown))
    })
    add("POST /channels/:channelId/webhooks", (request) => {
        const body = bodyOf(request)
        const name = readWebhookName(body.name, "name")
        const avatar = readWebhookAvatar(body.avatar)
        const loc = enterChannel(request.path.split("/")[2])
        const violation = ctx.require({ request, ...loc, requiredBits: manageBits })
        const { guildState, channel } = loc
        assertRoom(guildState, channel.id, true)
        const place = { guild_id: guildState.guild.id, channel_id: channel.id }
        const webhook = Object.freeze(state.fixtures.webhook({ ...place, name, avatar, user: state.botUser }))
        store(guildState, undefined, webhook)
        audit(request, guildState, undefined, webhook)
        return answer(request, 200, webhookResponse(webhook), noted(violation))
    })
    add("GET /webhooks/:webhookId", (request) => answer(request, 200, webhookResponse(openAsBot(request).webhook)))
    add("PATCH /webhooks/:webhookId", (request) => {
        const body = bodyOf(request)
        const moveTo = requestId(body.channel_id)
        if (body.channel_id !== undefined && moveTo === undefined)
            throw WorldRefusal.field("channel_id", "INVALID_FORMAT")
        const changes = readChanges(body)
        const { guildState, webhook, violation } = openAsBot(request)
        const follower = !isIncoming(webhook)
        if (follower && body.avatar !== undefined) throw WorldRefusal.field("avatar", "INVALID_FORMAT")
        if (moveTo !== undefined && moveTo !== webhook.channel_id) {
            const target = ctx.enter(moveTo)
            // Only a text channel can follow an announcement channel
            if (follower && target && (target.kind !== "channel" || target.channel.type !== 0))
                throw new WorldRefusal(400, "INVALID_FOLLOW_TARGET_CHANNEL")
            if (enterChannel(moveTo).guildState !== guildState) throw unknownChannel()
            if (!canManage(guildState, moveTo)) throw new WorldRefusal(403, "MISSING_PERMISSIONS")
            assertRoom(guildState, moveTo, false)
        }
        const updated = Object.freeze({ ...webhook, ...changes, channel_id: moveTo ?? webhook.channel_id })
        store(guildState, webhook, updated)
        audit(request, guildState, webhook, updated)
        return answer(request, 200, webhookResponse(updated), noted(violation))
    })
    add("DELETE /webhooks/:webhookId", (request) => {
        const { guildState, webhook, violation } = openAsBot(request)
        store(guildState, webhook, undefined)
        audit(request, guildState, webhook)
        return answer(request, 204, undefined, noted(violation))
    })

    add("GET /webhooks/:webhookId/:token", (request) =>
        answer(request, 200, webhookTokenResponse(openByToken(request).webhook)),
    )
    add("PATCH /webhooks/:webhookId/:token", (request) => {
        const body = bodyOf(request)
        if (Object.keys(body).some((key) => key !== "name" && key !== "avatar"))
            throw new WorldRefusal(400, "INVALID_FORM_BODY")
        const changes = readChanges(body)
        const { guildState, webhook } = openByToken(request)
        const updated = Object.freeze({ ...webhook, ...changes })
        store(guildState, webhook, updated)
        return answer(request, 200, webhookTokenResponse(updated))
    })
    add("DELETE /webhooks/:webhookId/:token", (request) => {
        const { guildState, webhook } = openByToken(request)
        store(guildState, webhook, undefined)
        return answer(request, 204)
    })

    /** Find where a webhook writes: Its own channel, or the thread of that channel named by thread_id */
    const destination = (request: TestRequest, { guildState, webhook }: ReturnType<typeof openByToken>) => {
        const threadId = request.query.thread_id
        const thread = threadId === undefined ? undefined : guildState.threads.get(threadId)
        if (threadId !== undefined && thread?.parent_id !== webhook.channel_id) throw unknownChannel()
        const channelId = thread?.id ?? webhook.channel_id
        return { channelId, location: findChannelLocation(state, channelId) }
    }
    const readPost = (body: Record<string, unknown>, channel: WireChannel) => {
        const { thread_name: rawName, applied_tags: rawTags } = body
        if (rawName === undefined && rawTags === undefined) return undefined
        if (!threadOnlyTypes.has(channel.type)) throw new WorldRefusal(400, "WEBHOOK_THREAD_NAME_REQUIRES_FORUM")
        const name = typeof rawName === "string" ? normalizeText(rawName) : undefined
        if (rawName !== undefined && (!name || name.length > 100))
            throw WorldRefusal.field("thread_name", "STRING_LENGTH_INVALID")
        const tags = (Array.isArray(rawTags) ? rawTags : []).map(requestId)
        const requested = tags.filter((id) => id !== undefined)
        if (requested.length < tags.length || tags.length > 5)
            throw WorldRefusal.field("applied_tags", "INVALID_FORMAT")
        return name === undefined ? undefined : { name, requested }
    }
    add("POST /webhooks/:webhookId/:token", (request) => {
        const body = bodyOf(request)
        const found = openByToken(request)
        const { guildState, webhook } = found
        const channel = guildState.channels.get(webhook.channel_id)
        if (!channel || !canHoldWebhooks(channel)) throw unknownChannel()
        const author = webhookAuthor(webhook, body)
        const post = readPost(body, channel)
        const namesThread = request.query.thread_id !== undefined
        // A forum takes either the name of a new post or an existing one, never both and never neither
        if (threadOnlyTypes.has(channel.type) && namesThread === (post !== undefined))
            throw new WorldRefusal(400, namesThread ? "WEBHOOK_FORUM_TARGET_CONFLICT" : "WEBHOOK_FORUM_TARGET_REQUIRED")
        const place = destination(request, found)
        const messageId = state.fixtures.nextId()
        // A new post takes the ID of its first message
        const outgoing = { ...place, ...(post ? { channelId: messageId } : {}), body, webhook: author }
        const parts = readOutgoing(ctx, request, outgoing)
        const tags =
            post &&
            resolveWorldTags({
                parent: channel,
                requested: post.requested,
                previous: [],
                actor: webhookActor,
                editing: false,
            })
        const nonce = nonceKey(ctx, outgoing)
        const respond = (message: WireMessage) =>
            ["true", "True", "1"].includes(request.query.wait ?? "")
                ? answer(request, 200, message)
                : answer(request, 204)
        const sent = earlierSend(ctx, nonce, place.channelId)
        if (sent) return respond(webhookMessageResponse(state, sent))
        // Composing the message first leaves no empty post behind a refused one
        const composed = composeMessage(ctx, { ...outgoing, messageId, parts })
        if (post) {
            const loc = { kind: "channel", guildState, channel, thread: undefined } as const
            const start = { id: messageId, type: 11, webhookId: webhook.id, ...(tags ? { tags } : {}) }
            storeThread(ctx, loc, { name: post.name }, start)
        }
        const location = findChannelLocation(state, outgoing.channelId)
        const message = deliverMessage(ctx, composed, { ...outgoing, location })
        keepNonce(ctx, nonce, message)
        return respond(message)
    })

    /** Find a message by the webhook that wrote it. Any other message looks like an unknown one */
    const openMessage = (request: TestRequest) => {
        const found = openByToken(request)
        const place = destination(request, found)
        const message = state.messages.get(request.path.split("/")[5] ?? "")
        if (message?.channel_id !== place.channelId || message.webhook_id !== found.webhook.id)
            throw new WorldRefusal(404, "UNKNOWN_MESSAGE")
        return { ...place, message }
    }
    add("GET /webhooks/:webhookId/:token/messages/:messageId", (request) =>
        answer(request, 200, webhookMessageResponse(state, openMessage(request).message)),
    )
    add("PATCH /webhooks/:webhookId/:token/messages/:messageId", (request) => {
        const { message, channelId, location } = openMessage(request)
        const thread = guildOf(location)?.thread
        if (thread) assertThreadWrite("edit", inThread(state, webhookActor, thread))
        const { content, embeds, flags, allowed_mentions } = bodyOf(request)
        const body = { content, embeds, flags, allowed_mentions }
        const edit = { channelId, body, location, webhook: message.author, own: true }
        const stored = storeEdit(ctx, request, message, edit)
        return answer(request, 200, webhookMessageResponse(state, stored))
    })
    add("DELETE /webhooks/:webhookId/:token/messages/:messageId", (request) => {
        const { message, location } = openMessage(request)
        removeMessage(ctx, location, message)
        return answer(request, 204)
    })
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

    const refuse = (request: TestRequest, { status, code, errors, limit, violation }: WorldRefusal) =>
        answer(
            request,
            status,
            { code, ...(errors ? { errors } : {}), ...limit },
            violation ? { capabilityViolation: violation } : undefined,
        )

    const actor: RouteContext["actor"] = (location) => botActor(state, enforcePermissions, location)

    const enter: RouteContext["enter"] = (channelId) => {
        const location = channelId ? findChannelLocation(state, channelId) : undefined
        if (!enforcePermissions) return location
        if (!location || (location.kind === "thread" && !location.channel))
            throw new WorldRefusal(404, "UNKNOWN_CHANNEL")
        if (location.kind === "dm") return location
        if (!location.guildState.members.has(state.botUser.id)) throw new WorldRefusal(403, "MISSING_PERMISSIONS")
        if (!botCanSee(state, enforcePermissions, location)) throw new WorldRefusal(404, "UNKNOWN_CHANNEL")
        return location
    }

    const require: RouteContext["require"] = ({ request, guildState, channel, thread, requiredBits, checkExtra }) => {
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
        const refusal = new WorldRefusal(403, "MISSING_PERMISSIONS")
        refusal.violation = violation
        if (violation !== undefined) {
            state.capabilityViolations.push(violation)
            if (enforceCapabilities?.mode !== "record") throw refusal
        }
        if (enforcePermissions) {
            const effective = memberPermissions(guildState, state.botUser.id, channel, thread)
            if (!hasAllPermissions(effective, effectiveRequiredBits) || checkExtra?.(effective) === false) throw refusal
        }
        return violation
    }

    const guardWrite: RouteContext["guardWrite"] = (input) => {
        try {
            return { denied: false, violation: require(input) }
        } catch (error) {
            if (!(error instanceof WorldRefusal)) throw error
            return { denied: true, response: refuse(input.request, error) }
        }
    }

    const guardRead: RouteContext["guardRead"] = ({ request, guildState, requiredBits }) => {
        if (!enforcePermissions || requiredBits === 0n) return undefined
        const effective = memberPermissions(guildState, state.botUser.id)
        return hasAllPermissions(effective, requiredBits) ? undefined : forbidden(request)
    }

    // The gateway leaves out events of channels the bot cannot see, and changes to messages it cannot read
    const reaches = (type: string, payload: object) => {
        const scoped = /^(?:MESSAGE|THREAD)_/.test(type) || type === "CHANNEL_PINS_UPDATE" || type === "WEBHOOKS_UPDATE"
        if (!enforcePermissions || !scoped) return true
        const { channel_id, message_id, id } = payload as Partial<Record<string, string>>
        const location = findChannelLocation(state, channel_id ?? id ?? "")
        const target = guildOf(location)
        if (!target) return true
        if (!botCanSee(state, enforcePermissions, target)) return false
        const open = !type.startsWith("MESSAGE_") || type === "MESSAGE_CREATE" || type === "MESSAGE_DELETE_BULK"
        return open || botCanRead(state, enforcePermissions, location, message_id ?? id ?? "")
    }
    const dispatch: RouteContext["dispatch"] = (type, payload) => {
        if (syncGateway && emit !== undefined && reaches(type, payload)) emit(type, payload)
    }
    const dispatchChannel: RouteContext["dispatchChannel"] = (guildState, before, after) => {
        const sees = (channel: WireChannel | undefined) =>
            channel !== undefined &&
            hasAllPermissions(actor({ guildState, channel }).permissions, Permissions.ViewChannel)
        if (sees(after)) dispatch(sees(before) ? "CHANNEL_UPDATE" : "CHANNEL_CREATE", after!)
        else if (sees(before)) dispatch("CHANNEL_DELETE", before!)
    }

    const add = (matcher: string, handler: (request: TestRequest) => TestResponse) => {
        const respond = (request: TestRequest) => {
            try {
                return handler(request)
            } catch (error) {
                if (error instanceof WorldRefusal) return refuse(request, error)
                throw error
            }
        }
        handles.push(rest.respond(matcher, respond))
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
        enter,
        actor,
        require,
        guardWrite,
        guardRead,
        dispatch,
        dispatchChannel,
        add,
    }

    installReadAndDmRoutes(ctx)
    installRoleAndMemberRoutes(ctx)
    installChannelAndThreadRoutes(ctx)
    installMessagePinAndReactionRoutes(ctx, statefulMessages)
    installWebhookRoutes(ctx)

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
    const allWebhooks = new Map<string, WireWebhook>()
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
        for (const [id, webhook] of guildState.webhooks) allWebhooks.set(id, webhook)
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
        webhooks: mapToRecord(allWebhooks),
        auditLogs: Object.freeze(allAuditLogs),
        capabilityViolations: Object.freeze([...state.capabilityViolations]),
    })
}

/**
 * Create a seeded in-memory Fluxer server with multi-guild state, default roles (@everyone, Moderator and Bot),
 * built-in and custom personas (owner, moderator, member and dm), channels, threads, direct messages, bans,
 * webhooks, pins, synthetic audit logs, stateful messages, persona voting and reaction tracking.
 * The seeded bot has ordinary messaging permissions. Permission and role hierarchy checks are enabled by default.
 * Supply botPermissions for features such as moderation or channel management. Capability checks and gateway
 * synchronization are optional. Pass the world to createTestClient({ world }) or createTestBot({ world }), or
 * install its REST routes manually with world.install(test.rest).
 * Message writes store decimal embed colors as numbers, defaulting to zero. Invalid colors return HTTP 400 without storing a message or thread.
 * Replies, forwards, attachments, mentions and nonces behave as on Fluxer, and a missing message returns HTTP 404
 * UNKNOWN_MESSAGE. Webhooks follow Fluxer's permissions, limits, tokens and mention defaults. To let a webhook client
 * reach them, pass the test client's transport to it. Rate limits, slow mode, following announcement channels and
 * server-side link previews are not simulated.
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
        let byEmoji = reactionStore.get(messageId)
        const key = reactionKey(byEmoji, emoji)
        // Seeded totals can already include the bot, which then cannot react again and takes its own share back
        const message = userId === botUser.id ? messages.get(messageId) : undefined
        const seeded = message?.reactions?.find((entry) => entry.me && reactionWireKey(entry.emoji) === key)
        if (message && seeded) {
            if (action === "add") return false
            const left = message.reactions!.flatMap((entry) =>
                entry !== seeded ? [entry] : entry.count > 1 ? [{ ...entry, count: entry.count - 1, me: false }] : [],
            )
            messages.set(messageId, Object.freeze({ ...message, reactions: Object.freeze(left) }))
            return true
        }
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
        byEmoji.delete(reactionKey(byEmoji, emoji))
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
        nonces: new Map(),
        startedThreads: new Set(),
        dmPins: new Map(),
        startedThread: ({ id, channel_id }) => {
            for (const { threads } of guildStates.values()) {
                const thread = threads.get(id)
                if (thread?.parent_id === channel_id) return thread
            }
            return undefined
        },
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
        webhooks: primary.guildState.webhooks,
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
    worldStates.set(world, state)
    return Object.freeze(world)
}
