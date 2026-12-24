/**
 * Mention parsing for TestWorld: Which accounts, roles and channels a message notifies.
 * Follows fluxer_api/src/api/channel/services/message/MessageMentionService.ts and the mention rules of
 * fluxer_common/js/fluxer-markdown-parser/rust/src at dceea4e2. Code blocks, inline code, links and backslash escapes
 * hide a mention, while other Markdown keeps it.
 * Invariant: Zero Node.js, Effect or Buffer imports so TestWorld stays browser-safe.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { inputId } from "../decode/primitives.js"
import type { WireRole, WireUser } from "./fixtures.js"
import { WorldRefusal } from "./world-permissions.js"

/** Alternatives in the parser's order. Only the mention groups capture, so everything else is skipped as one token */
const mentionToken =
    /\\(?:`{3,}|[[\]()\\*_~`@#\-|:<>])|(?:(`{3,})[\s\S]*?\1)|(?:(?<!`)(`{1,2})(?!`)(?:\\.|[^\n\\])*?(?<!`)\2(?!`))|https?:\/\/[^\s<>]+|<@!?(\d+)>|<@&(\d+)>|<#(\d+)>|(@everyone)|(@here)/g

export interface ContentMentions {
    readonly users: Set<string>
    readonly roles: Set<string>
    readonly channels: Set<string>
    everyone: boolean
    here: boolean
}

export function readContentMentions(...texts: readonly unknown[]): ContentMentions {
    const found: ContentMentions = {
        users: new Set(),
        roles: new Set(),
        channels: new Set(),
        everyone: false,
        here: false,
    }
    const add = (target: Set<string>, digits: string | undefined) => {
        const id = digits === undefined ? 0n : BigInt(digits)
        if (id !== 0n) target.add(String(id))
    }
    for (const text of texts) {
        if (typeof text !== "string") continue
        for (const [, , , user, role, channel, everyone, here] of text.matchAll(mentionToken)) {
            add(found.users, user)
            add(found.roles, role)
            add(found.channels, channel)
            if (everyone) found.everyone = true
            if (here) found.here = true
        }
    }
    return found
}

/** Every text of an embed whose mentions Fluxer resolves without notifying anyone */
export function readEmbedMentions(embeds: readonly unknown[]): ReadonlySet<string> {
    const texts: unknown[] = []
    const read = (value: unknown, ...keys: readonly string[]) => {
        if (typeof value !== "object" || value === null) return
        for (const key of keys) texts.push((value as Record<string, unknown>)[key])
    }
    for (const embed of embeds) {
        if (typeof embed !== "object" || embed === null) continue
        const { author, footer, image, thumbnail, fields } = embed as Record<string, unknown>
        read(embed, "title", "description")
        read(author, "name")
        read(footer, "text")
        for (const media of [image, thumbnail]) read(media, "description")
        for (const field of Array.isArray(fields) ? fields : []) read(field, "name", "value")
    }
    return readContentMentions(...texts).users
}

export interface MentionInput {
    readonly content: string
    readonly authorId: string
    /** The raw allowed_mentions object. Null allows every kind of mention, as an omitted field does */
    readonly allowed: unknown
    readonly repliedUserId?: string | undefined
    /** One-to-one conversations notify neither everyone nor the author of the message replied to */
    readonly directMessage: boolean
    readonly canMentionEveryone: boolean
    /** Accounts that can be mentioned: Every known account in a community, only the participants elsewhere */
    readonly users: ReadonlyMap<string, WireUser>
    readonly roles?: ReadonlyMap<string, WireRole>
}

export interface ResolvedMentions {
    readonly mentions: readonly WireUser[]
    readonly mention_roles: readonly string[]
    readonly everyone: boolean
    readonly here: boolean
}

const readIds = (value: unknown) =>
    Array.isArray(value)
        ? value.map((id) => inputId(typeof id === "number" ? String(id) : id)).filter((id) => id !== undefined)
        : undefined

export function resolveWorldMentions(input: MentionInput): ResolvedMentions {
    const { authorId, repliedUserId, directMessage, canMentionEveryone, users, roles } = input
    const found = readContentMentions(input.content)
    const allowed =
        typeof input.allowed === "object" && input.allowed !== null
            ? (input.allowed as Record<string, unknown>)
            : undefined
    if (repliedUserId !== undefined && repliedUserId !== authorId && !directMessage && allowed?.replied_user !== false)
        found.users.add(repliedUserId)
    let everyoneAllowed = canMentionEveryone && !directMessage
    if (allowed) {
        const allowedUsers = readIds(allowed.users)
        const allowedRoles = readIds(allowed.roles)
        const empty =
            allowed.parse === undefined &&
            allowedUsers === undefined &&
            allowedRoles === undefined &&
            allowed.replied_user === undefined
        const parse: readonly unknown[] = Array.isArray(allowed.parse)
            ? allowed.parse
            : empty || allowedUsers !== undefined || allowedRoles !== undefined
              ? []
              : ["users", "roles", "everyone"]
        if (Array.isArray(allowed.parse) && parse.length > 0 && (allowedUsers?.length || allowedRoles?.length))
            throw WorldRefusal.field("allowed_mentions", "PARSE_AND_USERS_OR_ROLES_CANNOT_BE_USED_TOGETHER")
        const keep = (mentions: Set<string>, ids: readonly string[] = [], kept?: string) => {
            for (const id of mentions) if (id !== kept && !ids.includes(id)) mentions.delete(id)
        }
        const keptReply = empty || allowed.replied_user === false ? undefined : repliedUserId
        if (!parse.includes("users")) keep(found.users, allowedUsers, keptReply)
        if (!parse.includes("roles")) keep(found.roles, allowedRoles)
        everyoneAllowed &&= parse.includes("everyone")
    }
    return {
        mentions: Object.freeze([...found.users].map((id) => users.get(id)).filter((user) => user !== undefined)),
        mention_roles: Object.freeze(
            [...found.roles].filter((id) => {
                const role = roles?.get(id)
                return role !== undefined && (canMentionEveryone || role.mentionable)
            }),
        ),
        everyone: everyoneAllowed && found.everyone,
        here: everyoneAllowed && found.here,
    }
}
