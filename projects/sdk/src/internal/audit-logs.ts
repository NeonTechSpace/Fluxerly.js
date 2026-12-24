/**
 * Audit-log reads: Page queries and the projection of audit entries, including gateway audit entries.
 * Invariant: Reasons, options and changes are projected as provider data and never used as safe diagnostic text.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type {
    AuditLogActionType,
    AuditLogChange,
    AuditLogChangeValue,
    AuditLogEntry,
    AuditLogOptions,
    AuditLogPage,
    AuditLogPermissionsDiff,
    AuditLogWebhook,
} from "#sdk/audit-logs"
import { AuditLogActions } from "#sdk/audit-logs"
import type { ForumTag } from "#sdk/channels"
import { decodeForumDefaultReaction, decodeForumTag, decodeThread } from "./channel-decode.js"
import { decodeUser } from "./users.js"
import { InputValidationFailure, inputValidationFailure, unsupportedKeyFailure } from "#sdk/input-validation"
import type { GuildRequest } from "./guilds.js"
import { count as nonNegativeInt32, identifier, inputId, optionalNullableText, record } from "./decode/primitives.js"
import { rejectCheck } from "./decode/trace.js"

/** Filters accept only known actions, while entries keep any action number, including one Fluxer adds later */
const actionTypes = new Set<number>(Object.values(AuditLogActions))
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)
const strictNonNegativeInt = /^(?:0|[1-9][0-9]*)$/
const actionType = (value: unknown): value is AuditLogActionType => typeof value === "number" && actionTypes.has(value)
const nullableIdentifier = (value: unknown): value is string | null => value === null || identifier(value)

function changeValue(value: unknown): AuditLogChangeValue | undefined {
    if (typeof value === "string" || typeof value === "boolean" || value === null) return value
    if (typeof value === "number") return Number.isFinite(value) ? value : undefined
    if (Array.isArray(value)) {
        if (value.every((item) => typeof item === "string")) return Object.freeze([...value] as string[])
        if (value.every((item) => typeof item === "number" && Number.isFinite(item)))
            return Object.freeze([...value] as number[])
        // A forum or media channel change records available_tags as tag objects
        const tags: ForumTag[] = []
        for (const item of value) {
            const tag = decodeForumTag(item)
            if (!tag) return undefined
            tags.push(tag)
        }
        return Object.freeze(tags)
    }
    if (!record(value)) return undefined
    // A forum or media channel change records default_reaction_emoji as an object of its two emoji fields
    if ("emoji_id" in value || "emoji_name" in value) return decodeForumDefaultReaction(value)
    const hasAdded = value.added !== undefined
    const hasRemoved = value.removed !== undefined
    if (!hasAdded && !hasRemoved) return undefined
    const added = hasAdded ? value.added : []
    const removed = hasRemoved ? value.removed : []
    if (!Array.isArray(added) || !Array.isArray(removed)) return undefined
    if (!added.every((item) => typeof item === "string") || !removed.every((item) => typeof item === "string"))
        return undefined
    return Object.freeze({
        added: Object.freeze([...added]),
        removed: Object.freeze([...removed]),
    }) as AuditLogPermissionsDiff
}

function changes(value: unknown): readonly AuditLogChange[] | undefined {
    if (!Array.isArray(value)) return undefined
    const result: AuditLogChange[] = []
    for (const item of value) {
        if (!record(item) || typeof item.key !== "string") return undefined
        const oldValue = item.old_value === undefined ? undefined : changeValue(item.old_value)
        const newValue = item.new_value === undefined ? undefined : changeValue(item.new_value)
        if (
            (item.old_value !== undefined && oldValue === undefined) ||
            (item.new_value !== undefined && newValue === undefined)
        )
            return undefined
        result.push(
            Object.freeze({
                key: item.key,
                ...(oldValue === undefined ? {} : { oldValue }),
                ...(newValue === undefined ? {} : { newValue }),
            }),
        )
    }
    return Object.freeze(result)
}

// oxlint-disable-next-line complexity -- a flat decoder, one optional field check and one field mapping per audit option
function options(value: unknown): AuditLogOptions | undefined {
    if (!record(value)) return undefined
    if (
        (value.channel_id !== undefined && typeof value.channel_id !== "string") ||
        (value.count !== undefined && !finite(value.count)) ||
        (value.delete_member_days !== undefined && typeof value.delete_member_days !== "string") ||
        (value.self_assignable !== undefined && typeof value.self_assignable !== "boolean") ||
        (value.delete_message_seconds !== undefined &&
            (!finite(value.delete_message_seconds) ||
                !Number.isSafeInteger(Math.round(value.delete_message_seconds * 1000)))) ||
        (value.id !== undefined && typeof value.id !== "string") ||
        (value.integration_type !== undefined && !finite(value.integration_type)) ||
        (value.message_id !== undefined && typeof value.message_id !== "string") ||
        (value.members_removed !== undefined && !finite(value.members_removed)) ||
        (value.role_name !== undefined && typeof value.role_name !== "string") ||
        (value.type !== undefined && !finite(value.type)) ||
        (value.inviter_id !== undefined && typeof value.inviter_id !== "string") ||
        (value.max_age !== undefined && !finite(value.max_age)) ||
        (value.max_uses !== undefined && !finite(value.max_uses)) ||
        (value.temporary !== undefined && typeof value.temporary !== "boolean") ||
        (value.uses !== undefined && !finite(value.uses))
    )
        return undefined
    return Object.freeze({
        ...(value.channel_id === undefined ? {} : { channelId: value.channel_id }),
        ...(value.count === undefined ? {} : { count: value.count }),
        ...(value.delete_member_days === undefined ? {} : { deleteMemberDays: value.delete_member_days }),
        ...(value.self_assignable === undefined ? {} : { selfAssignable: value.self_assignable }),
        // Fluxer records seconds, and the SDK reports milliseconds like the ban input
        ...(value.delete_message_seconds === undefined
            ? {}
            : { deleteMessagesMs: Math.round((value.delete_message_seconds as number) * 1000) }),
        ...(value.id === undefined ? {} : { id: value.id }),
        ...(value.integration_type === undefined ? {} : { integrationType: value.integration_type }),
        ...(value.message_id === undefined ? {} : { messageId: value.message_id }),
        ...(value.members_removed === undefined ? {} : { membersRemoved: value.members_removed }),
        ...(value.role_name === undefined ? {} : { roleName: value.role_name }),
        ...(value.type === undefined ? {} : { type: value.type }),
        ...(value.inviter_id === undefined ? {} : { inviterId: value.inviter_id }),
        ...(value.max_age === undefined ? {} : { maxAgeSeconds: value.max_age }),
        ...(value.max_uses === undefined ? {} : { maxUses: value.max_uses }),
        ...(value.temporary === undefined ? {} : { temporary: value.temporary }),
        ...(value.uses === undefined ? {} : { uses: value.uses }),
    })
}

function entry(value: unknown): AuditLogEntry | undefined {
    if (
        !record(value) ||
        !identifier(value.id) ||
        !nonNegativeInt32(value.action_type) ||
        (value.user_id !== undefined && !nullableIdentifier(value.user_id)) ||
        !optionalNullableText(value.target_id) ||
        (value.reason !== undefined && typeof value.reason !== "string")
    )
        return undefined
    const itemOptions = value.options === undefined ? undefined : options(value.options)
    const itemChanges = value.changes === undefined ? undefined : changes(value.changes)
    if ((value.options !== undefined && !itemOptions) || (value.changes !== undefined && !itemChanges)) return undefined
    return Object.freeze({
        id: value.id,
        actionType: value.action_type,
        ...(value.user_id === undefined ? {} : { userId: value.user_id }),
        ...(value.target_id === undefined ? {} : { targetId: value.target_id }),
        ...(value.reason === undefined ? {} : { reason: value.reason }),
        ...(itemOptions === undefined ? {} : { options: itemOptions }),
        ...(itemChanges === undefined ? {} : { changes: itemChanges }),
    })
}

/** REST and gateway audit options share numeric and boolean types, with older string forms normalized here */
export function decodeAuditLogEntry(value: unknown): AuditLogEntry | undefined {
    if (!record(value) || value.options === undefined) return entry(value)
    if (!record(value.options)) return undefined
    const normalized: Record<string, unknown> = { ...value.options }
    for (const key of [
        "count",
        "delete_message_seconds",
        "integration_type",
        "members_removed",
        "type",
        "max_age",
        "max_uses",
        "uses",
    ]) {
        const item = normalized[key]
        if (typeof item !== "string") continue
        if (key === "type") {
            const trimmed = item.trim()
            if (trimmed === "") {
                delete normalized[key]
                continue
            }
            const lower = trimmed.toLowerCase()
            if (lower === "role") {
                normalized[key] = 0
                continue
            }
            if (lower === "member") {
                normalized[key] = 1
                continue
            }
            const parsedType = strictNonNegativeInt.test(trimmed) ? Number(trimmed) : -1
            normalized[key] = Number.isSafeInteger(parsedType) ? parsedType : -1
            continue
        }
        const parsed = Number(item)
        if (Number.isNaN(parsed) && item.trim().toLowerCase() !== "nan") delete normalized[key]
        else normalized[key] = parsed
    }
    if (typeof normalized.temporary === "string") {
        normalized.temporary = normalized.temporary === "true" || normalized.temporary === "1"
    }
    if (!normalized.delete_member_days && typeof normalized.delete_message_days === "string")
        normalized.delete_member_days = normalized.delete_message_days
    return entry({ ...value, options: normalized })
}

function webhook(value: unknown): AuditLogWebhook | undefined {
    if (
        !record(value) ||
        !identifier(value.id) ||
        (value.type !== 1 && value.type !== 2) ||
        (value.guild_id !== undefined && !nullableIdentifier(value.guild_id)) ||
        (value.channel_id !== undefined && !nullableIdentifier(value.channel_id)) ||
        typeof value.name !== "string" ||
        !optionalNullableText(value.avatar_hash)
    )
        return undefined
    return Object.freeze({
        id: value.id,
        type: value.type,
        ...(value.guild_id === undefined ? {} : { guildId: value.guild_id }),
        ...(value.channel_id === undefined ? {} : { channelId: value.channel_id }),
        name: value.name,
        ...(value.avatar_hash === undefined ? {} : { avatarHash: value.avatar_hash }),
    })
}

interface EncodedAuditLogQuery {
    readonly limit: number
    readonly before?: string
    readonly after?: string
    readonly userId?: string
    readonly actionType?: AuditLogActionType
    readonly params: URLSearchParams
}

/** The trimmed ID of a supplied caller value, or undefined when absent or refused */
const optionalId = (value: unknown) => (value === undefined ? undefined : inputId(value))

function encodeQuery(query?: unknown): EncodedAuditLogQuery | InputValidationFailure {
    const input = query === undefined ? {} : query
    if (!record(input)) return inputValidationFailure("query", "type", "Audit log query must be an object")
    const unsupported = unsupportedKeyFailure(
        input,
        ["limit", "before", "after", "userId", "actionType"],
        "query",
        "an audit log query",
    )
    if (unsupported) return unsupported
    const limit = input.limit === undefined ? 50 : input.limit
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100)
        return inputValidationFailure("query.limit", "range", "Audit log limit must be an integer from 1 through 100")
    const before = optionalId(input.before)
    if (input.before !== undefined && before === undefined)
        return inputValidationFailure(
            "query.before",
            "format",
            "Audit log before cursor must be a decimal entry ID string",
        )
    const after = optionalId(input.after)
    if (input.after !== undefined && after === undefined)
        return inputValidationFailure(
            "query.after",
            "format",
            "Audit log after cursor must be a decimal entry ID string",
        )
    if (input.before !== undefined && input.after !== undefined)
        return inputValidationFailure(
            "query",
            "relationship",
            "Audit log query cannot combine before and after cursors",
        )
    const userId = optionalId(input.userId)
    if (input.userId !== undefined && userId === undefined)
        return inputValidationFailure(
            "query.userId",
            "format",
            "Audit log user IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    if (input.actionType !== undefined && !actionType(input.actionType))
        return inputValidationFailure(
            "query.actionType",
            "allowedValue",
            "Audit log action type must be a supported action value",
        )
    const params = new URLSearchParams({ limit: String(limit) })
    if (before !== undefined) params.set("before", before)
    if (after !== undefined) params.set("after", after)
    if (userId !== undefined) params.set("user_id", userId)
    if (input.actionType !== undefined) params.set("action_type", String(input.actionType))
    return {
        limit,
        ...(before === undefined ? {} : { before }),
        ...(after === undefined ? {} : { after }),
        ...(userId === undefined ? {} : { userId }),
        ...(input.actionType === undefined ? {} : { actionType: input.actionType }),
        params,
    }
}

function decodeAuditLogPage(value: unknown, query: EncodedAuditLogQuery, guildId: string): AuditLogPage | undefined {
    if (!record(value) || !Array.isArray(value.audit_log_entries) || value.audit_log_entries.length > query.limit)
        return undefined
    // Fluxer lists the threads that thread actions target, and leaves the list out for callers that cannot see threads
    const threadValues = value.threads === undefined ? [] : value.threads
    if (!Array.isArray(value.users) || !Array.isArray(value.webhooks) || !Array.isArray(threadValues)) return undefined
    const entries: AuditLogEntry[] = []
    const unfiltered = query.userId === undefined && query.actionType === undefined
    const seen = new Set<string>()
    let previous = query.before === undefined ? undefined : BigInt(query.before)
    for (const source of value.audit_log_entries) {
        const item = entry(source)
        if (
            !item ||
            (query.userId !== undefined && item.userId !== query.userId) ||
            (query.actionType !== undefined && item.actionType !== query.actionType)
        )
            return undefined
        // When merged or hidden records leave an after page short, Fluxer reads on from the page's lowest record, which
        // returns the higher ones again (fluxer_api/src/api/guild/services/GuildService.ts:344-384 at dceea4e2)
        if (query.after !== undefined && seen.has(item.id)) continue
        seen.add(item.id)
        entries.push(item)
        const id = BigInt(item.id)
        // An unfiltered read merges neighboring message deletions of one actor and channel into a bulk deletion with a new,
        // higher ID, which stays where the deletions were
        // (fluxer_api/src/api/guild/GuildAuditLogService.ts:153-181, 257-283 at dceea4e2)
        if (previous !== undefined && id >= previous) {
            if (unfiltered && item.actionType === AuditLogActions.MessageBulkDelete && id > previous) continue
            return rejectCheck("order")
        }
        previous = id
    }
    if (query.after !== undefined && entries.some((item) => BigInt(item.id) <= BigInt(query.after!)))
        return rejectCheck("order")
    const users = []
    const userIds = new Set<string>()
    for (const source of value.users) {
        const user = decodeUser(source)
        if (!user || userIds.has(user.id)) return undefined
        userIds.add(user.id)
        users.push(user)
    }
    const webhooks = []
    const webhookIds = new Set<string>()
    for (const source of value.webhooks) {
        const item = webhook(source)
        if (!item || webhookIds.has(item.id)) return undefined
        webhookIds.add(item.id)
        webhooks.push(item)
    }
    const threads = []
    const threadIds = new Set<string>()
    for (const source of threadValues) {
        const thread = decodeThread(source)
        if (!thread || thread.guildId !== guildId || threadIds.has(thread.id)) return undefined
        threadIds.add(thread.id)
        threads.push(thread)
    }
    return Object.freeze({
        entries: Object.freeze(entries),
        users: Object.freeze(users),
        webhooks: Object.freeze(webhooks),
        threads: Object.freeze(threads),
    })
}

/** Builds a remote-only audit-log page request without cache admission */
export function auditLogPage(rawGuildId: string, query?: unknown): GuildRequest<AuditLogPage> | InputValidationFailure {
    const encoded = encodeQuery(query)
    const guildId = inputId(rawGuildId)
    if (guildId === undefined)
        return inputValidationFailure(
            "guildId",
            "format",
            "Guild IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    if (encoded instanceof InputValidationFailure) return encoded
    return {
        guildId,
        bucket: "guild:audit-logs",
        path: `/guilds/${guildId}/audit-logs?${encoded.params}`,
        method: "GET",
        status: 200,
        decode: (value) => decodeAuditLogPage(value, encoded, guildId),
    }
}
