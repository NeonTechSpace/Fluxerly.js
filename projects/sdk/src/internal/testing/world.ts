/**
 * Seeded in-memory Fluxer community for offline testing, the CLI simulator and the browser playground.
 * Invariant: Zero Node.js, Effect or Buffer imports so browser bundles and default testing entry points share the exact
 * same world state and REST route handlers.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { normalizeText } from "../text-normalize.js"
import {
    createFixtures,
    fixtureTimestamp,
    type Fixtures,
    type WireChannel,
    type WireGuild,
    type WireGuildCreate,
    type WireMember,
    type WireMessage,
    type WireRole,
    type WireUser,
} from "./fixtures.js"
import type {
    TestPersona,
    TestPersonaName,
    TestRequest,
    TestResponse,
    TestWorld,
    TestWorldApplication,
    TestWorldDmChannel,
    TestWorldHandledEvent,
    TestWorldInstallOptions,
    TestWorldOptions,
    TestWorldReactionState,
    TestWorldRestTarget,
} from "./types.js"

const testWorldBrand = Symbol.for("fluxerly.testing.world")

/** Supported option keys of {@link TestWorldOptions} */
export const testWorldOptionKeys: readonly string[] = Object.freeze([
    "fixtures",
    "guild",
    "botUser",
    "roles",
    "channels",
    "members",
    "messages",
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

// Raw permission bits matching Permissions in guilds.ts, kept inline to avoid transitive Node.js imports
const permKickMembers = 1n << 1n
const permBanMembers = 1n << 2n
const permAdministrator = 1n << 3n
const permAddReactions = 1n << 6n
const permViewChannel = 1n << 10n
const permSendMessages = 1n << 11n
const permManageMessages = 1n << 13n
const permReadMessageHistory = 1n << 16n
const permModerateMembers = 1n << 40n

const defaultBasePermissions = permViewChannel | permSendMessages | permReadMessageHistory | permAddReactions
const defaultModPermissions =
    defaultBasePermissions | permKickMembers | permBanMembers | permManageMessages | permModerateMembers

const decimalIdPattern = /^(0|[1-9][0-9]*)$/
const customMarkupPattern = /^<(a)?:([A-Za-z0-9_-]{1,32}):(0|[1-9][0-9]*)>$/
const customColonPattern = /^([A-Za-z0-9_-]{1,32}):(0|[1-9][0-9]*)$/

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
        /[%/:<>]/.test(normalized)
    )
        return undefined
    return { key: normalized, wire: { name: normalized } }
}

/** Decode a URL-encoded reaction emoji path segment without throwing on malformed escapes */
function decodeEmojiSegment(segment: string): string {
    try {
        return decodeURIComponent(segment)
    } catch {
        // allow-silent: A malformed percent-encoding stays as the literal path segment for reaction matching
        return segment
    }
}

/** Normalize an incoming reaction key (markup, name:id or Unicode) into the map's canonical form */
function canonicalReactionKey(raw: string): string {
    return parseTestReactionEmoji(raw)?.key ?? raw
}

/** Turn a request embed into the response shape, adding the rich type, media flags and field inline defaults */
export function echoedEmbed(embed: unknown): unknown {
    if (typeof embed !== "object" || embed === null) return embed
    const withDefaults = (value: unknown, defaults: object) =>
        typeof value === "object" && value !== null ? { ...defaults, ...value } : value
    const { image, thumbnail, fields, ...rest } = embed as Record<string, unknown>
    return {
        type: "rich",
        ...rest,
        ...(image === undefined ? {} : { image: withDefaults(image, { flags: 0 }) }),
        ...(thumbnail === undefined ? {} : { thumbnail: withDefaults(thumbnail, { flags: 0 }) }),
        ...(Array.isArray(fields) ? { fields: fields.map((field) => withDefaults(field, { inline: false })) } : {}),
    }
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

function seedCustomCollections(
    context: {
        readonly fixtures: Fixtures
        readonly guild: WireGuild
        readonly defaultChannel: WireChannel
        readonly roles: Map<string, WireRole>
        readonly channels: Map<string, WireChannel>
        readonly members: Map<string, WireMember>
        readonly users: Map<string, WireUser>
        readonly messages: Map<string, WireMessage>
    },
    options: TestWorldOptions,
): void {
    const { fixtures, guild, defaultChannel } = context
    if (options.roles !== undefined) {
        if (!Array.isArray(options.roles)) throw new TypeError("Test world roles must be an array")
        for (const override of options.roles) {
            const role = fixtures.role({ ...override })
            context.roles.set(role.id, role)
        }
    }
    if (options.channels !== undefined) {
        if (!Array.isArray(options.channels)) throw new TypeError("Test world channels must be an array")
        for (const override of options.channels) {
            const id = typeof override.id === "string" ? override.id : fixtures.nextId()
            const channel = fixtures.channel({ guild_id: guild.id, ...override, id })
            context.channels.set(channel.id, channel)
        }
    }
    if (options.members !== undefined) {
        if (!Array.isArray(options.members)) throw new TypeError("Test world members must be an array")
        for (const override of options.members) {
            const user = override.user ?? fixtures.user({ id: fixtures.nextId() })
            const member = fixtures.member({ guild_id: guild.id, ...override, user })
            context.users.set(member.user.id, member.user)
            context.members.set(member.user.id, member)
        }
    }
    if (options.messages !== undefined) {
        if (!Array.isArray(options.messages)) throw new TypeError("Test world messages must be an array")
        for (const override of options.messages) {
            const message = fixtures.message({ channel_id: defaultChannel.id, guild_id: guild.id, ...override })
            context.messages.set(message.id, message)
            if (!context.users.has(message.author.id)) context.users.set(message.author.id, message.author)
        }
    }
}

interface WorldRouteState {
    readonly fixtures: Fixtures
    readonly guild: WireGuild
    readonly botUser: WireUser
    readonly botMember: WireMember
    readonly application: TestWorldApplication
    readonly roles: Map<string, WireRole>
    readonly channels: Map<string, WireChannel>
    readonly dmChannels: Map<string, TestWorldDmChannel>
    readonly members: Map<string, WireMember>
    readonly users: Map<string, WireUser>
    readonly messages: Map<string, WireMessage>
    readonly reactionStore: Map<string, Map<string, Set<string>>>
    readonly recordReaction: (messageId: string, emoji: string, userId: string, action: "add" | "remove") => void
    readonly clearReactions: (messageId: string, emoji?: string) => void
}

function queryChannelMessages(state: WorldRouteState, request: TestRequest, channelId: string): readonly WireMessage[] {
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

function queryReactionUsers(
    state: WorldRouteState,
    request: TestRequest,
    messageId: string,
    rawEmoji: string,
): { readonly items: readonly WireUser[]; readonly has_more: boolean; readonly next_after: string | null } {
    const limit = parseLimit(request.query.limit, 25, 100)
    const after = request.query.after
    const key = canonicalReactionKey(decodeEmojiSegment(rawEmoji))
    const users = state.reactionStore.get(messageId)?.get(key)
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

function queryGuildMembers(state: WorldRouteState, request: TestRequest): readonly WireMember[] {
    const limit = parseLimit(request.query.limit, 100, 1000)
    const after = request.query.after
    const sorted = [...state.members.values()].sort((left, right) => compareSnowflakes(left.user.id, right.user.id))
    const filtered =
        after === undefined ? sorted : sorted.filter((member) => compareSnowflakes(member.user.id, after) > 0)
    return filtered.slice(0, limit)
}

function buildWorldMessage(
    state: WorldRouteState,
    input: {
        readonly channelId: string
        readonly messageId: string
        readonly body: Record<string, unknown>
        readonly edit: boolean
        readonly previous?: WireMessage | undefined
    },
): WireMessage {
    const { channelId, messageId, body, edit, previous } = input
    const content =
        body.content === null
            ? ""
            : typeof body.content === "string"
              ? normalizeText(body.content)
              : typeof previous?.content === "string"
                ? previous.content
                : ""
    const embeds = Array.isArray(body.embeds)
        ? body.embeds.map(echoedEmbed)
        : Array.isArray(previous?.embeds)
          ? previous.embeds
          : []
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
        edited_timestamp: edit ? fixtureTimestamp : null,
    })
    return Object.freeze(message)
}

function installWorldRoutes(
    state: WorldRouteState,
    rest: TestWorldRestTarget,
    options: TestWorldInstallOptions | undefined,
): () => void {
    const statefulMessages = options?.statefulMessages !== false
    const onHandled = options?.onHandled
    const handles: { remove(): void }[] = []

    const answer = (
        request: TestRequest,
        status: number,
        body?: unknown,
        extras?: Omit<TestWorldHandledEvent, "request" | "status" | "body">,
    ): TestResponse => {
        onHandled?.({
            request,
            status,
            ...(body === undefined ? {} : { body }),
            ...extras,
        })
        return body === undefined ? { status } : { status, body }
    }

    const notFound = (request: TestRequest, code: string, message: string): TestResponse =>
        answer(request, 404, { code, message })

    const add = (matcher: string, handler: (request: TestRequest) => TestResponse) => {
        handles.push(rest.respond(matcher, handler))
    }

    add("GET /guilds/:guildId", (request) => {
        const [, , guildId] = request.path.split("/")
        return guildId === state.guild.id
            ? answer(request, 200, state.guild)
            : notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
    })
    add("GET /guilds/:guildId/roles", (request) => {
        const [, , guildId] = request.path.split("/")
        return guildId === state.guild.id
            ? answer(request, 200, [...state.roles.values()])
            : notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
    })
    add("GET /guilds/:guildId/channels", (request) => {
        const [, , guildId] = request.path.split("/")
        return guildId === state.guild.id
            ? answer(request, 200, [...state.channels.values()])
            : notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
    })
    add("GET /guilds/:guildId/members", (request) => {
        const [, , guildId] = request.path.split("/")
        return guildId === state.guild.id
            ? answer(request, 200, queryGuildMembers(state, request))
            : notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
    })
    add("GET /guilds/:guildId/members/:userId", (request) => {
        const [, , guildId, , userId] = request.path.split("/")
        if (guildId !== state.guild.id) return notFound(request, "UNKNOWN_GUILD", "Unknown Guild")
        const member = userId === "@me" ? state.botMember : userId ? state.members.get(userId) : undefined
        return member ? answer(request, 200, member) : notFound(request, "UNKNOWN_MEMBER", "Unknown Member")
    })
    add("GET /channels/:channelId", (request) => {
        const [, , channelId] = request.path.split("/")
        const channel = channelId ? (state.channels.get(channelId) ?? state.dmChannels.get(channelId)) : undefined
        return channel ? answer(request, 200, channel) : notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
    })
    add("GET /users/:userId", (request) => {
        const [, , userId] = request.path.split("/")
        const user = userId === "@me" ? state.botUser : userId ? state.users.get(userId) : undefined
        return user ? answer(request, 200, user) : notFound(request, "UNKNOWN_USER", "Unknown User")
    })
    add("GET /users/@me/channels", (request) => answer(request, 200, [...state.dmChannels.values()]))
    add("POST /users/@me/channels", (request) => {
        const body = isPlainObject(request.body) ? request.body : {}
        const recipientId = typeof body.recipient_id === "string" ? body.recipient_id : undefined
        if (!recipientId) return notFound(request, "UNKNOWN_USER", "Unknown User")
        for (const existing of state.dmChannels.values())
            if (existing.recipients.some((recipient) => recipient.id === recipientId))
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
        const before = request.query.before
        const visible =
            (after === undefined || compareSnowflakes(state.guild.id, after) > 0) &&
            (before === undefined || compareSnowflakes(state.guild.id, before) < 0)
        const summary = { ...state.guild, permissions: permAdministrator.toString(), threads_active: true }
        return answer(request, 200, visible ? [summary] : [])
    })
    add("GET /oauth2/applications/@me", (request) => answer(request, 200, state.application))
    add("POST /channels/:channelId/typing", (request) => answer(request, 204))

    add("GET /channels/:channelId/messages", (request) => {
        const [, , channelId] = request.path.split("/")
        if (!channelId || (!state.channels.has(channelId) && !state.dmChannels.has(channelId)))
            return notFound(request, "UNKNOWN_CHANNEL", "Unknown Channel")
        return answer(request, 200, queryChannelMessages(state, request, channelId))
    })
    add("GET /channels/:channelId/messages/:messageId", (request) => {
        const [, , channelId, , messageId] = request.path.split("/")
        const message = messageId ? state.messages.get(messageId) : undefined
        return message && message.channel_id === channelId
            ? answer(request, 200, message)
            : notFound(request, "UNKNOWN_MESSAGE", "Unknown Message")
    })
    add("DELETE /channels/:channelId/messages/:messageId", (request) => {
        const [, , channelId, , messageId] = request.path.split("/")
        const existing = messageId ? state.messages.get(messageId) : undefined
        if (existing !== undefined && existing.channel_id !== channelId)
            return notFound(request, "UNKNOWN_MESSAGE", "Unknown Message")
        if (messageId) {
            state.messages.delete(messageId)
            state.clearReactions(messageId)
        }
        return answer(request, 204, undefined, messageId ? { deletedMessageId: messageId } : undefined)
    })

    add("PUT /channels/:channelId/messages/:messageId/reactions/:emoji/@me", (request) => {
        const [, , , , messageId, , rawEmoji] = request.path.split("/")
        if (messageId && rawEmoji)
            state.recordReaction(messageId, decodeEmojiSegment(rawEmoji), state.botUser.id, "add")
        return answer(request, 204)
    })
    add("DELETE /channels/:channelId/messages/:messageId/reactions/:emoji/:userId", (request) => {
        const [, , , , messageId, , rawEmoji, userId] = request.path.split("/")
        if (messageId && rawEmoji && userId) {
            const actorId = userId === "@me" ? state.botUser.id : userId
            state.recordReaction(messageId, decodeEmojiSegment(rawEmoji), actorId, "remove")
        }
        return answer(request, 204)
    })
    add("DELETE /channels/:channelId/messages/:messageId/reactions/:emoji", (request) => {
        const [, , , , messageId, , rawEmoji] = request.path.split("/")
        if (messageId && rawEmoji) state.clearReactions(messageId, decodeEmojiSegment(rawEmoji))
        return answer(request, 204)
    })
    add("DELETE /channels/:channelId/messages/:messageId/reactions", (request) => {
        const [, , , , messageId] = request.path.split("/")
        if (messageId) state.clearReactions(messageId)
        return answer(request, 204)
    })
    add("GET /channels/:channelId/messages/:messageId/reactions/:emoji/users", (request) => {
        const [, , , , messageId, , rawEmoji] = request.path.split("/")
        const page =
            messageId && rawEmoji
                ? queryReactionUsers(state, request, messageId, rawEmoji)
                : { items: [], has_more: false, next_after: null }
        return answer(request, 200, page)
    })

    if (statefulMessages) {
        add("POST /channels/:channelId/messages", (request) => {
            const [, , channelId] = request.path.split("/")
            const body = isPlainObject(request.body) ? request.body : {}
            const message = buildWorldMessage(state, {
                channelId: channelId!,
                messageId: state.fixtures.nextId(),
                body,
                edit: false,
            })
            state.messages.set(message.id, message)
            return answer(request, 200, message, { sentMessage: message })
        })
        add("PATCH /channels/:channelId/messages/:messageId", (request) => {
            const [, , channelId, , messageId] = request.path.split("/")
            const stored = messageId ? state.messages.get(messageId) : undefined
            if (stored === undefined || stored.channel_id !== channelId)
                return notFound(request, "UNKNOWN_MESSAGE", "Unknown Message")
            const body = isPlainObject(request.body) ? request.body : {}
            const message = buildWorldMessage(state, {
                channelId: channelId!,
                messageId: messageId!,
                body,
                edit: true,
                previous: stored,
            })
            state.messages.set(message.id, message)
            return answer(request, 200, message, { editedMessage: message })
        })
    }

    return () => {
        for (const handle of handles) handle.remove()
        handles.length = 0
    }
}

/**
 * Create a seeded in-memory Fluxer community with default roles (@everyone, Moderator and Bot), four built-in personas
 * (owner, moderator, member and dm), a text channel, a direct-message channel, bot application metadata, stateful
 * messages and reaction tracking. Pass it to createTestClient({ world }) or createTestBot({ world }), or install its
 * REST routes manually with world.install(test.rest)
 *
 * @example
 * ```ts
 * import assert from "node:assert/strict"
 * import { createTestBot, createTestWorld } from "@neontechspace/fluxerly/testing"
 *
 * export async function worldExample() {
 *     const world = createTestWorld({ guild: { name: "Test Community" } })
 *     await using bot = createTestBot({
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
 *     await bot.ready()
 *     const [reply] = await bot.say("!guild", { persona: "moderator" })
 *     assert.equal(reply?.content, "Test Community")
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

    const fixtures = options.fixtures ?? createFixtures()
    const { channel: defaultChannelId, user: defaultUserId } = fixtures.ids

    const modRoleId = fixtures.nextId()
    const botRoleId = fixtures.nextId()
    const modUserId = fixtures.nextId()
    const memberUserId = fixtures.nextId()
    const dmChannelId = fixtures.nextId()

    const ownerUser = fixtures.user({ id: defaultUserId, username: "owner", global_name: "Owner" })
    const modUser = fixtures.user({ id: modUserId, username: "moderator", global_name: "Moderator" })
    const memberUser = fixtures.user({ id: memberUserId, username: "member", global_name: "Member" })
    const botUser = fixtures.botUser(options.botUser === undefined ? undefined : { ...options.botUser })

    const guild = fixtures.guild({
        owner_id: ownerUser.id,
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
        position: 3,
        permissions: permAdministrator.toString(),
    })

    const ownerMember = fixtures.member({ guild_id: guild.id, user: ownerUser, roles: [] })
    const modMember = fixtures.member({ guild_id: guild.id, user: modUser, roles: [modRoleId] })
    const memberMember = fixtures.member({ guild_id: guild.id, user: memberUser, roles: [] })
    const botMember = fixtures.member({ guild_id: guild.id, user: botUser, roles: [botRoleId] })

    const channel = fixtures.channel({ id: defaultChannelId, guild_id: guild.id })
    const dmChannel: TestWorldDmChannel = Object.freeze({
        id: dmChannelId,
        type: 1,
        recipients: Object.freeze([ownerUser]),
        name: null,
        icon: null,
        owner_id: null,
        last_message_id: null,
    })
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

    const personas: Readonly<Record<TestPersonaName, TestPersona>> = Object.freeze({
        owner: Object.freeze({
            name: "owner",
            user: ownerUser,
            member: ownerMember,
            channelId: channel.id,
            guildId: guild.id,
        }),
        moderator: Object.freeze({
            name: "moderator",
            user: modUser,
            member: modMember,
            channelId: channel.id,
            guildId: guild.id,
        }),
        member: Object.freeze({
            name: "member",
            user: memberUser,
            member: memberMember,
            channelId: channel.id,
            guildId: guild.id,
        }),
        dm: Object.freeze({
            name: "dm",
            user: ownerUser,
            channelId: dmChannel.id,
        }),
    })

    const roles = new Map<string, WireRole>([
        [everyoneRole.id, everyoneRole],
        [modRole.id, modRole],
        [botRole.id, botRole],
    ])
    const channels = new Map<string, WireChannel>([[channel.id, channel]])
    const dmChannels = new Map<string, TestWorldDmChannel>([[dmChannel.id, dmChannel]])
    const members = new Map<string, WireMember>([
        [ownerUser.id, ownerMember],
        [modUser.id, modMember],
        [memberUser.id, memberMember],
        [botUser.id, botMember],
    ])
    const users = new Map<string, WireUser>([
        [ownerUser.id, ownerUser],
        [modUser.id, modUser],
        [memberUser.id, memberUser],
        [botUser.id, botUser],
    ])
    const messages = new Map<string, WireMessage>()
    const reactionStore = new Map<string, Map<string, Set<string>>>()

    seedCustomCollections(
        { fixtures, guild, defaultChannel: channel, roles, channels, members, users, messages },
        options,
    )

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
            reactors.add(userId)
            return
        }
        const reactors = byEmoji?.get(key)
        if (!reactors) return
        reactors.delete(userId)
        if (reactors.size === 0) byEmoji!.delete(key)
        if (byEmoji!.size === 0) reactionStore.delete(messageId)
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

    const guildCreate = (): WireGuildCreate => {
        const wireMembers = [...members.values()].map((entry) => {
            const { guild_id: _, ...member } = entry
            return member
        })
        return fixtures.guildCreate({
            id: guild.id,
            guild: { ...guild },
            roles: [...roles.values()],
            channels: [...channels.values()],
            members: wireMembers,
            member_count: wireMembers.length,
        })
    }

    const routeState: WorldRouteState = {
        fixtures,
        guild,
        botUser,
        botMember,
        application,
        roles,
        channels,
        dmChannels,
        members,
        users,
        messages,
        reactionStore,
        recordReaction,
        clearReactions,
    }

    const world: TestWorld = {
        fixtures,
        guild,
        botUser,
        botMember,
        application,
        personas,
        channel,
        dmChannel,
        roles,
        channels,
        dmChannels,
        members,
        users,
        messages,
        guildCreate,
        reactions,
        recordReaction,
        clearReactions,
        install: (rest, installOptions) => installWorldRoutes(routeState, rest, installOptions),
    }
    Object.defineProperty(world, testWorldBrand, { value: true })
    return Object.freeze(world)
}
