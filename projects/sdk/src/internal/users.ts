/**
 * User and private-conversation operations and projections.
 * Invariant: Public user reads and cache writes retain only the public-field allowlist, while users.fetchSelf returns
 * SelfUser and strips private fields before writing to the user cache.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type { GuildMember } from "#sdk/guilds"
import type {
    DirectMessageChannel,
    DirectMessageCloseOptions,
    DirectMessageGroupEdit,
    DirectMessageLatestMessages,
    MutualGuild,
    ProfileBadge,
    SelfUser,
    User,
    UserConnection,
    UserPremiumType,
    UserProfile,
    UserProfileFields,
    UserProfileQuery,
    UserTagCheckInput,
    UserTagCheckResult,
} from "#sdk/users"
import type { MessageCore } from "#sdk/messages"
import type { MessageDecoder } from "./message-fields.js"
import { decodeMessage } from "./message.js"
import { decodeSelfUser } from "./decode/self-user.js"
import { decodeUser, publicUserFromSelf } from "./decode/user.js"
import { decodeMember } from "./guilds.js"
import {
    base64Image,
    base64ImageExplanation,
    clearsImage,
    identifier,
    inputId,
    int32,
    nullableText,
    optionalNullableText,
    record,
    safeInteger as integer,
    snapshotArray,
} from "./decode/primitives.js"
import { rejectCheck } from "./decode/trace.js"
import { timestamp } from "./decode/timestamp.js"
import { InputValidationFailure, inputValidationFailure, unsupportedKeyFailure } from "#sdk/input-validation"
import { channelName, normalizedText } from "./field-text.js"
import { defaultBodyLimit } from "./request-body-limits.js"

export { decodeUser }

/** Validated requests executed by the client's shared REST scheduler */
export interface UserRequest<A> {
    readonly majorId: string
    readonly path: string
    readonly method: "GET" | "POST" | "PATCH" | "DELETE"
    readonly status: 200 | 204
    readonly json?: string
    readonly decode: (value: unknown) => A | undefined
    readonly resource: "users" | "directMessages"
    readonly id?: string
    readonly replace?: boolean
    /** Marks an ID-less write that opens one private conversation, so the cache keeps other conversations */
    readonly opensConversation?: boolean
    readonly verifyType?: "private" | "group"
    /** Skips all user-cache conflict guards and writes while retaining the shared REST scheduler and retries */
    readonly noCache?: boolean
    /** A POST that only reads, so its failures count as reads like those of a GET. It is not sent again automatically */
    readonly read?: true
    /** Allowed caller option keys validated by executeUserOperation */
    readonly optionKeys?: readonly string[]
    /** Project a decoded value before storing it in the user cache (e.g. stripping SelfUser private fields) */
    readonly cacheProject?: (value: unknown) => User | DirectMessageChannel
    /** Evict cached messages for this channel after completion when deleteMessages is requested */
    readonly clearMessages?: true
}

type UserValidationResult<A> = UserRequest<A> | InputValidationFailure

const maxInt32 = 2_147_483_647
const maxGroupRecipients = 49
const tagUsernamePattern = /^[A-Za-z0-9_]{1,32}$/u
const tagDiscriminatorPattern = /^[0-9]{1,4}$/u

const text = (value: unknown, min: number, max: number): value is string =>
    // oxlint-disable-next-line typescript/no-misused-spread -- length limits count Unicode code points
    typeof value === "string" && [...value].length >= min && [...value].length <= max

function decodeRecipients(values: readonly unknown[]): User[] | undefined {
    const recipients: User[] = []
    const ids = new Set<string>()
    for (const input of values) {
        const user = decodeUser(input)
        if (!user || ids.has(user.id)) return undefined
        ids.add(user.id)
        recipients.push(user)
    }
    return recipients
}

function decodeNicknames(value: unknown): Record<string, string> | undefined {
    const nicknames: Record<string, string> = {}
    if (value === undefined) return nicknames
    if (!record(value)) return undefined
    for (const [id, nick] of Object.entries(value)) {
        if (!identifier(id) || !text(nick, 1, 32)) return undefined
        nicknames[id] = nick
    }
    return nicknames
}

/** Decode one verified external connection from a user profile or OAuth connections list */
function decodeUserConnection(value: unknown): UserConnection | undefined {
    if (
        !record(value) ||
        typeof value.id !== "string" ||
        (value.type !== "bsky" && value.type !== "domain" && value.type !== "oauth") ||
        typeof value.name !== "string" ||
        typeof value.verified !== "boolean" ||
        !integer(value.visibility_flags) ||
        value.visibility_flags < 0 ||
        value.visibility_flags > maxInt32 ||
        !integer(value.sort_order) ||
        value.sort_order < 0 ||
        value.sort_order > maxInt32 ||
        !optionalNullableText(value.provider_id) ||
        !optionalNullableText(value.url)
    )
        return undefined
    return Object.freeze({
        id: value.id,
        type: value.type,
        name: value.name,
        verified: value.verified,
        visibilityFlags: value.visibility_flags,
        sortOrder: value.sort_order,
        providerId: value.provider_id ?? null,
        url: value.url ?? null,
    })
}

// oxlint-disable-next-line complexity -- a flat decoder, one check and one field mapping per channel field
export function decodeDirectMessage(value: unknown): DirectMessageChannel | undefined {
    if (
        !record(value) ||
        !identifier(value.id) ||
        (value.type !== 1 && value.type !== 3) ||
        (value.guild_id !== undefined && value.guild_id !== null) ||
        (!(value.type === 3 && value.recipients === undefined) && !Array.isArray(value.recipients)) ||
        !optionalNullableText(value.name) ||
        !optionalNullableText(value.icon) ||
        (value.owner_id !== undefined && value.owner_id !== null && !identifier(value.owner_id)) ||
        (value.last_message_id !== undefined && value.last_message_id !== null && !identifier(value.last_message_id)) ||
        (value.last_pin_timestamp !== undefined &&
            value.last_pin_timestamp !== null &&
            !timestamp(value.last_pin_timestamp)) ||
        (value.nsfw !== undefined && typeof value.nsfw !== "boolean")
    )
        return undefined
    const recipients = decodeRecipients((value.recipients ?? []) as unknown[])
    if (!recipients) return undefined
    const nicknames = decodeNicknames(value.nicks)
    if (!nicknames) return undefined
    return Object.freeze({
        id: value.id,
        type: value.type === 1 ? "dm" : "group",
        recipients: Object.freeze(recipients),
        name: value.name ?? null,
        icon: value.icon ?? null,
        ownerId: value.owner_id ?? null,
        lastMessageId: value.last_message_id ?? null,
        nicknames: Object.freeze(nicknames),
        ...(value.last_pin_timestamp === undefined ? {} : { lastPinTimestamp: value.last_pin_timestamp }),
        ...(value.nsfw === undefined ? {} : { nsfw: value.nsfw }),
    }) as DirectMessageChannel
}

export function userFetch(rawId: string): UserValidationResult<User> {
    const id = rawId === "@me" ? rawId : inputId(rawId)
    if (id === undefined)
        return inputValidationFailure(
            "userId",
            "format",
            "User IDs must be decimal strings or @me, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    return {
        majorId: id,
        path: `/users/${id}`,
        method: "GET",
        status: 200,
        resource: "users",
        ...(id === "@me" ? {} : { id }),
        decode: (value) => {
            const user = decodeUser(value)
            return user === undefined || id === "@me" || user.id === id ? user : rejectCheck("targetMismatch")
        },
    }
}

/** Fetch the authenticated account as SelfUser while projecting only public User fields into the cache */
export function userFetchSelf(): UserRequest<SelfUser> {
    return {
        majorId: "@me",
        path: "/users/@me",
        method: "GET",
        status: 200,
        resource: "users",
        cacheProject: (value) => publicUserFromSelf(value as SelfUser),
        decode: decodeSelfUser,
    }
}

/** Check whether a username and discriminator combination is already taken via GET /users/check-tag */
export function userCheckTag(input: UserTagCheckInput): UserValidationResult<UserTagCheckResult> {
    if (!record(input)) return inputValidationFailure("input", "type", "User tag check input must be an object")
    const unsupported = unsupportedKeyFailure(input, ["username", "discriminator"], "input", "the tag check input")
    if (unsupported) return unsupported
    if (typeof input.username !== "string" || !tagUsernamePattern.test(input.username))
        return inputValidationFailure(
            "input.username",
            "format",
            "Usernames for tag checks must contain 1 through 32 ASCII letters, digits or underscores",
        )
    if (typeof input.discriminator !== "string" || !tagDiscriminatorPattern.test(input.discriminator))
        return inputValidationFailure(
            "input.discriminator",
            "format",
            "Discriminators for tag checks must contain 1 through 4 ASCII digits",
        )
    const params = new URLSearchParams({
        username: input.username,
        discriminator: input.discriminator,
    })
    return {
        majorId: "check-tag",
        path: `/users/check-tag?${params}`,
        method: "GET",
        status: 200,
        resource: "users",
        noCache: true,
        decode: (value) => {
            if (!record(value) || typeof value.taken !== "boolean") return undefined
            return Object.freeze({ taken: value.taken })
        },
    }
}

function decodeMutualGuilds(value: unknown): readonly MutualGuild[] | undefined {
    if (!Array.isArray(value)) return undefined
    const guilds: MutualGuild[] = []
    for (const item of value) {
        if (!record(item) || !identifier(item.id) || !nullableText(item.nick)) return undefined
        guilds.push(Object.freeze({ id: item.id, nickname: item.nick }))
    }
    return Object.freeze(guilds)
}

function decodeMutualFriends(value: unknown): readonly User[] | undefined {
    if (!Array.isArray(value)) return undefined
    const users: User[] = []
    for (const item of value) {
        const user = decodeUser(item)
        if (!user) return undefined
        users.push(user)
    }
    return Object.freeze(users)
}

function decodeConnectedAccounts(value: unknown): readonly UserConnection[] | undefined {
    if (!Array.isArray(value)) return undefined
    const connections: UserConnection[] = []
    for (const item of value) {
        const connection = decodeUserConnection(item)
        if (!connection) return undefined
        connections.push(connection)
    }
    return Object.freeze(connections)
}

function decodeProfileExtras(value: Record<string, unknown>) {
    let mutualGuilds: readonly MutualGuild[] | undefined
    if (value.mutual_guilds !== undefined) {
        mutualGuilds = decodeMutualGuilds(value.mutual_guilds)
        if (mutualGuilds === undefined) return undefined
    }
    let mutualFriends: readonly User[] | undefined
    if (value.mutual_friends !== undefined) {
        mutualFriends = decodeMutualFriends(value.mutual_friends)
        if (mutualFriends === undefined) return undefined
    }
    let connectedAccounts: readonly UserConnection[] | undefined
    if (value.connected_accounts !== undefined) {
        connectedAccounts = decodeConnectedAccounts(value.connected_accounts)
        if (connectedAccounts === undefined) return undefined
    }
    if (value.timezone_offset !== undefined && value.timezone_offset !== null && !int32(value.timezone_offset))
        return undefined
    if (
        value.premium_type !== undefined &&
        value.premium_type !== 0 &&
        value.premium_type !== 1 &&
        value.premium_type !== 2
    )
        return undefined
    if (value.premium_since !== undefined && typeof value.premium_since !== "string") return undefined
    if (value.premium_lifetime_sequence !== undefined && !int32(value.premium_lifetime_sequence)) return undefined
    if (!optionalNullableText(value.operator_pass_since)) return undefined
    if (value.hidden_profile_badge_count !== undefined && !integer(value.hidden_profile_badge_count)) return undefined
    return {
        ...(mutualGuilds === undefined ? {} : { mutualGuilds }),
        ...(mutualFriends === undefined ? {} : { mutualFriends }),
        ...(connectedAccounts === undefined ? {} : { connectedAccounts }),
        ...(value.timezone_offset === undefined ? {} : { timezoneOffset: value.timezone_offset as number | null }),
        ...(value.premium_type === undefined ? {} : { premiumType: value.premium_type as UserPremiumType }),
        ...(value.premium_since === undefined ? {} : { premiumSince: value.premium_since }),
        ...(value.premium_lifetime_sequence === undefined
            ? {}
            : { premiumLifetimeSequence: value.premium_lifetime_sequence }),
        ...(value.operator_pass_since === undefined
            ? {}
            : { operatorPassSince: value.operator_pass_since as string | null }),
        ...(value.hidden_profile_badge_count === undefined
            ? {}
            : { hiddenProfileBadgeCount: value.hidden_profile_badge_count }),
    }
}

/** Build one explicit profile read with optional guild context and mutual expansions */
export function userProfile(rawId: string, query?: UserProfileQuery): UserValidationResult<UserProfile> {
    const id = inputId(rawId)
    if (id === undefined)
        return inputValidationFailure(
            "userId",
            "format",
            "User IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    if (query !== undefined && !record(query))
        return inputValidationFailure("query", "type", "User profile query must be an object")
    const unsupported = record(query)
        ? unsupportedKeyFailure(
              query,
              ["guildId", "withMutualFriends", "withMutualGuilds"],
              "query",
              "the user profile query",
          )
        : undefined
    if (unsupported) return unsupported
    const guildId = record(query) && query.guildId !== undefined ? inputId(query.guildId) : undefined
    if (record(query) && query.guildId !== undefined && guildId === undefined)
        return inputValidationFailure(
            "query.guildId",
            "format",
            "Guild IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    const withMutualFriends = record(query) ? query.withMutualFriends : undefined
    if (withMutualFriends !== undefined && typeof withMutualFriends !== "boolean")
        return inputValidationFailure(
            "query.withMutualFriends",
            "type",
            'The query option "withMutualFriends" must be a boolean',
        )
    const withMutualGuilds = record(query) ? query.withMutualGuilds : undefined
    if (withMutualGuilds !== undefined && typeof withMutualGuilds !== "boolean")
        return inputValidationFailure(
            "query.withMutualGuilds",
            "type",
            'The query option "withMutualGuilds" must be a boolean',
        )
    const params = new URLSearchParams()
    if (guildId !== undefined) params.set("guild_id", guildId)
    if (withMutualFriends === true) params.set("with_mutual_friends", "true")
    if (withMutualGuilds === true) params.set("with_mutual_guilds", "true")
    const search = params.toString()
    const path = `/users/${id}/profile${search === "" ? "" : `?${search}`}`
    return {
        majorId: id,
        path,
        method: "GET",
        status: 200,
        resource: "users",
        noCache: true,
        decode: (value) => {
            if (
                !record(value) ||
                !record(value.user) ||
                !record(value.user_profile) ||
                (value.profile_limited !== undefined && typeof value.profile_limited !== "boolean")
            )
                return undefined
            const user = decodeUser(value.user)
            if (!user) return undefined
            const profile = decodeUserProfileFields(value.user_profile, true)
            if (!profile) return undefined
            if (user.id !== id) return rejectCheck("targetMismatch")

            let guildMember: GuildMember | undefined
            const member = value.guild_member
            if (member !== undefined) {
                if (!record(member) || guildId === undefined) return undefined
                if (member.guild_id !== undefined && (!identifier(member.guild_id) || member.guild_id !== guildId))
                    return undefined
                if (member.user !== undefined && (!record(member.user) || member.user.id !== id)) return undefined
                const decodedMember = decodeMember(member, guildId)
                if (decodedMember === undefined || decodedMember.userId !== id || decodedMember.guildId !== guildId)
                    return undefined
                guildMember = decodedMember
            }

            let guildProfile: UserProfileFields | null = null
            if (value.guild_member_profile !== undefined && value.guild_member_profile !== null) {
                if (guildId === undefined) return undefined
                const decodedGuildProfile = decodeUserProfileFields(value.guild_member_profile, false)
                if (!decodedGuildProfile) return undefined
                guildProfile = decodedGuildProfile
            }
            let profileBadges: readonly ProfileBadge[] | undefined
            if (value.profile_badges !== undefined) {
                if (!Array.isArray(value.profile_badges)) return undefined
                const badges: ProfileBadge[] = []
                for (const entry of value.profile_badges as unknown[]) {
                    const badge = decodeProfileBadge(entry)
                    if (!badge) return undefined
                    badges.push(badge)
                }
                profileBadges = Object.freeze(badges)
            }
            const extras = decodeProfileExtras(value)
            if (extras === undefined) return undefined
            return Object.freeze({
                user,
                profile,
                guildProfile,
                isLimited: value.profile_limited === true,
                ...(profileBadges === undefined ? {} : { profileBadges }),
                ...(guildMember === undefined ? {} : { guildMember }),
                ...extras,
            })
        },
    }
}

/** Decode one profile badge, keeping a kind this SDK does not know as Fluxer sent it */
// oxlint-disable-next-line complexity -- a flat decoder, one check and one field mapping per badge field
function decodeProfileBadge(value: unknown): ProfileBadge | undefined {
    if (
        !record(value) ||
        typeof value.kind !== "string" ||
        typeof value.label !== "string" ||
        !nullableText(value.asset) ||
        !(value.aspect_ratio === null || (typeof value.aspect_ratio === "number" && value.aspect_ratio > 0)) ||
        !nullableText(value.caption) ||
        !nullableText(value.href)
    )
        return undefined
    // Instances from before custom badges send neither key nor asset_url, and their key always equals kind
    const key = value.key === undefined ? value.kind : value.key
    const assetUrl = value.asset_url === undefined ? null : value.asset_url
    if (typeof key !== "string" || !nullableText(assetUrl)) return undefined
    if (value.small_asset !== undefined && typeof value.small_asset !== "string") return undefined
    if (value.count !== undefined && value.count !== null && !integer(value.count)) return undefined
    if (!optionalNullableText(value.accessible_label)) return undefined
    if (!optionalNullableText(value.quote)) return undefined
    let details: ProfileBadge["details"]
    if (value.details !== undefined && value.details !== null) {
        const { title, lines } = record(value.details) ? value.details : {}
        if (typeof title !== "string" || !Array.isArray(lines) || !lines.every((line) => typeof line === "string"))
            return undefined
        details = Object.freeze({ title, lines: Object.freeze([...(lines as string[])]) })
    }
    return Object.freeze({
        key,
        kind: value.kind,
        label: value.label,
        asset: value.asset,
        assetUrl,
        ...(value.small_asset === undefined ? {} : { smallAsset: value.small_asset }),
        aspectRatio: value.aspect_ratio,
        caption: value.caption,
        href: value.href,
        ...(typeof value.count === "number" ? { count: value.count } : {}),
        ...(typeof value.accessible_label === "string" ? { accessibleLabel: value.accessible_label } : {}),
        ...(details === undefined ? {} : { details }),
        ...(typeof value.quote === "string" ? { quote: value.quote } : {}),
    })
}

function decodeUserProfileFields(value: unknown, accountProfile: boolean): UserProfileFields | undefined {
    if (
        !record(value) ||
        !nullableText(value.bio) ||
        !nullableText(value.pronouns) ||
        !nullableText(value.banner) ||
        !(value.accent_color === null || integer(value.accent_color))
    )
        return undefined
    let bannerColor: number | null | undefined
    if (accountProfile && value.banner_color !== undefined) {
        if (!(value.banner_color === null || integer(value.banner_color))) return undefined
        bannerColor = value.banner_color
    }
    const profile: UserProfileFields = {
        bio: value.bio,
        pronouns: value.pronouns,
        banner: value.banner,
        ...(bannerColor === undefined ? {} : { bannerColor }),
        accentColor: value.accent_color,
    }
    return Object.freeze(profile)
}

export function directMessageOpen(rawId: string): UserValidationResult<DirectMessageChannel> {
    const id = inputId(rawId)
    if (id === undefined)
        return inputValidationFailure(
            "userId",
            "format",
            "User IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    // The ID is at most 19 digits, so this body stays far below Fluxer's default limit
    const json = JSON.stringify({ recipient_id: id })
    return {
        majorId: "@me",
        path: "/users/@me/channels",
        method: "POST",
        status: 200,
        resource: "directMessages",
        opensConversation: true,
        json,
        decode: (value) => {
            const channel = decodeDirectMessage(value)
            return channel === undefined || (channel.type === "dm" && channel.recipients.some((user) => user.id === id))
                ? channel
                : rejectCheck("targetMismatch")
        },
    }
}

/** Open a new group direct message conversation with 1 through 49 distinct decimal recipient IDs */
export function directMessageOpenGroup(rawRecipientIds: readonly string[]): UserValidationResult<DirectMessageChannel> {
    if (!Array.isArray(rawRecipientIds))
        return inputValidationFailure("recipientIds", "type", "Group DM recipient IDs must be an array")
    const items = snapshotArray(rawRecipientIds, maxGroupRecipients)
    if (items === undefined || items.length === 0)
        return inputValidationFailure(
            "recipientIds",
            "length",
            `Group DM creation requires 1 through ${maxGroupRecipients} recipient IDs`,
        )
    const trimmed = items.map(inputId)
    if (!trimmed.every((id) => id !== undefined))
        return inputValidationFailure(
            "recipientIds[]",
            "format",
            "Recipient IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    if (new Set(trimmed).size !== trimmed.length)
        return inputValidationFailure("recipientIds", "unique", "Recipient IDs must be unique")
    const json = JSON.stringify({ recipients: trimmed })
    return {
        majorId: "@me",
        path: "/users/@me/channels",
        method: "POST",
        status: 200,
        resource: "directMessages",
        opensConversation: true,
        json,
        decode: (value) => {
            const channel = decodeDirectMessage(value)
            return channel === undefined || channel.type === "group" ? channel : rejectCheck("targetMismatch")
        },
    }
}

export function directMessageFetch(rawId: string): UserValidationResult<DirectMessageChannel> {
    const id = inputId(rawId)
    if (id === undefined)
        return inputValidationFailure(
            "channelId",
            "format",
            "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    return {
        majorId: id,
        id,
        path: `/channels/${id}`,
        method: "GET",
        status: 200,
        resource: "directMessages",
        decode: (value) => {
            const channel = decodeDirectMessage(value)
            return channel === undefined || channel.id === id ? channel : rejectCheck("targetMismatch")
        },
    }
}

export function directMessageList(): UserRequest<readonly DirectMessageChannel[]> {
    return {
        majorId: "@me",
        path: "/users/@me/channels",
        method: "GET",
        status: 200,
        resource: "directMessages",
        replace: true,
        decode: (value) => {
            if (!Array.isArray(value)) return undefined
            const result: DirectMessageChannel[] = []
            const ids = new Set<string>()
            for (const item of value) {
                // Personal notes are not conversations and are deliberately excluded
                if (record(item) && item.type === 999) continue
                const channel = decodeDirectMessage(item)
                if (!channel || ids.has(channel.id)) return undefined
                ids.add(channel.id)
                result.push(channel)
            }
            return Object.freeze(result)
        },
    }
}

/** Request latest messages only for explicit private-channel IDs, without cache admission or conversation enumeration */
export function directMessageLatestMessages(ids: readonly string[]): UserValidationResult<DirectMessageLatestMessages>
export function directMessageLatestMessages<M extends MessageCore>(
    ids: readonly string[],
    decode: MessageDecoder<M>,
): UserValidationResult<DirectMessageLatestMessages<M>>
export function directMessageLatestMessages(
    ids: readonly string[],
    decode: MessageDecoder<MessageCore> = decodeMessage,
): UserValidationResult<DirectMessageLatestMessages<MessageCore>> {
    if (!Array.isArray(ids)) return inputValidationFailure("channelIds", "type", "Channel IDs must be an array")
    const count = ids.length
    if (count === 0 || count > 100)
        return inputValidationFailure("channelIds", "length", "Latest-message reads require 1 through 100 channel IDs")
    // oxlint-disable-next-line unicorn/no-new-array -- preallocates the counted length once, and the loop below assigns every index
    const channelIds = new Array<string>(count)
    for (let index = 0; index < count; index++) channelIds[index] = ids[index]
    const trimmedIds = channelIds.map(inputId)
    if (!trimmedIds.every((id) => id !== undefined))
        return inputValidationFailure(
            "channelIds[]",
            "format",
            "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    if (new Set(trimmedIds).size !== trimmedIds.length)
        return inputValidationFailure("channelIds", "unique", "Channel IDs must be unique")
    const requested = trimmedIds as readonly string[]
    const json = JSON.stringify({ channels: requested })
    return {
        majorId: "@me",
        path: "/users/@me/channels/messages/preload",
        method: "POST",
        status: 200,
        resource: "directMessages",
        json,
        noCache: true,
        // Fluxer only reads here (user/services/UserChannelService.ts:257-289 at 5f3fc0b1)
        read: true,
        decode: (value) => {
            if (!record(value) || Object.keys(value).some((id) => !requested.includes(id))) return undefined
            const messages: Record<string, MessageCore | null> = {}
            for (const [id, item] of Object.entries(value)) {
                if (item === null) {
                    messages[id] = null
                    continue
                }
                const message = decode(item)
                if (!message || message.channelId !== id) return undefined
                messages[id] = message
            }
            const omittedChannelIds = requested.filter((id) => !(id in messages))
            return Object.freeze({
                messages: Object.freeze(messages),
                omittedChannelIds: Object.freeze(omittedChannelIds),
            })
        },
    }
}

export function directMessageEdit(
    rawId: string,
    input: DirectMessageGroupEdit,
): UserValidationResult<DirectMessageChannel> {
    const id = inputId(rawId)
    if (id === undefined)
        return inputValidationFailure(
            "channelId",
            "format",
            "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    if (!record(input)) return inputValidationFailure("input", "type", "Group DM input must be an object")
    if (Object.keys(input).length === 0)
        return inputValidationFailure("input", "required", "Group DM input must contain at least one field")
    const unsupported = unsupportedKeyFailure(
        input,
        ["name", "icon", "ownerId", "nicknames", "nsfw"],
        "input",
        "the group DM input",
    )
    if (unsupported) return unsupported
    // Fluxer reads an empty name as null, which clears it, and an empty owner ID as null, which changes nothing
    // (fluxer_api/src/api/Validator.ts:59-63, fluxer_api/src/api/channel/services/ChannelDataService.ts:183 and
    // fluxer_api/src/api/channel/services/channel_data/GroupDmUpdateService.ts:69-84 at 0098958f)
    if (input.name !== undefined && input.name !== null && input.name !== "" && !channelName(input.name))
        return inputValidationFailure(
            "input",
            "format",
            "Group DM name must be null or empty to clear it, or contain 1 through 100 UTF-16 code units after Fluxer's normalization, and at most 10,000 before it",
        )
    if (input.icon !== undefined && !clearsImage(input.icon) && !base64Image(input.icon))
        return inputValidationFailure("input", "format", base64ImageExplanation("Group DM icon", input.icon))
    const ownerId = input.ownerId === undefined || input.ownerId === "" ? input.ownerId : inputId(input.ownerId)
    if (input.ownerId !== undefined && ownerId === undefined)
        return inputValidationFailure(
            "input",
            "format",
            "Group DM owner IDs must be decimal strings or empty, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    if (input.nsfw !== undefined && input.nsfw !== null && typeof input.nsfw !== "boolean")
        return inputValidationFailure("input.nsfw", "type", 'The field "nsfw" must be a boolean or null')
    // Nickname keys are caller IDs, so the body carries them trimmed, and two keys that trim to one ID are refused
    let nicknames: Record<string, unknown> | null | undefined
    if (input.nicknames === undefined || input.nicknames === null) nicknames = input.nicknames
    else if (record(input.nicknames)) {
        nicknames = {}
        for (const [key, value] of Object.entries(input.nicknames)) {
            const nicknameId = inputId(key)
            if (
                nicknameId === undefined ||
                Object.hasOwn(nicknames, nicknameId) ||
                (value !== null && !normalizedText(value, 0, 32))
            ) {
                nicknames = undefined
                break
            }
            nicknames[nicknameId] = value
        }
    }
    if (input.nicknames !== undefined && input.nicknames !== null && nicknames === undefined)
        return inputValidationFailure(
            "nicknames",
            "format",
            "Group DM nicknames must map decimal user IDs to null or strings of at most 32 UTF-16 code units after Fluxer's normalization",
        )
    const json = JSON.stringify({
        name: input.name,
        icon: input.icon,
        owner_id: ownerId,
        nicks: nicknames,
        nsfw: input.nsfw,
    })
    if (json === "{}")
        return inputValidationFailure(
            "input",
            "required",
            "Group DM input must set at least one field to a defined value",
        )
    if (Buffer.byteLength(json) > defaultBodyLimit)
        return inputValidationFailure(
            "input",
            "size",
            "Group DM input must not exceed 15,029,592 encoded bytes, the most Fluxer accepts",
        )
    const current = directMessageFetch(id)
    if (current instanceof InputValidationFailure) return current
    return {
        ...current,
        method: "PATCH",
        json,
        verifyType: "group",
        decode: (value) => {
            const channel = decodeDirectMessage(value)
            return channel?.id === id && channel.type === "group" ? channel : undefined
        },
    }
}

export function directMessageClose(
    rawId: string,
    rawRecipient?: string,
    options?: DirectMessageCloseOptions,
): UserValidationResult<void> {
    const id = inputId(rawId)
    if (id === undefined)
        return inputValidationFailure(
            "channelId",
            "format",
            "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    const recipient = rawRecipient === undefined ? undefined : inputId(rawRecipient)
    if (rawRecipient !== undefined && recipient === undefined)
        return inputValidationFailure(
            "recipientId",
            "format",
            "Recipient IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    const params = new URLSearchParams()
    let clearMessages = false
    if (options !== undefined) {
        if (!record(options)) return inputValidationFailure("options", "type", "Operation options must be an object")
        if (options.silent !== undefined && typeof options.silent !== "boolean")
            return inputValidationFailure("options.silent", "type", 'The option "silent" must be a boolean')
        if (options.deleteMessages !== undefined && typeof options.deleteMessages !== "boolean")
            return inputValidationFailure(
                "options.deleteMessages",
                "type",
                'The option "deleteMessages" must be a boolean',
            )
        if (options.silent === true) params.set("silent", "true")
        if (options.deleteMessages === true) {
            params.set("delete_messages", "true")
            clearMessages = true
        }
    }
    const search = params.toString()
    return {
        majorId: id,
        id,
        path: `/channels/${id}${recipient === undefined ? "" : `/recipients/${recipient}`}${search === "" ? "" : `?${search}`}`,
        method: "DELETE",
        status: 204,
        resource: "directMessages",
        verifyType: recipient === undefined ? "private" : "group",
        optionKeys: ["timeoutMs", "signal", "silent", "deleteMessages"],
        ...(clearMessages ? { clearMessages: true as const } : {}),
        decode: () => undefined,
    }
}
