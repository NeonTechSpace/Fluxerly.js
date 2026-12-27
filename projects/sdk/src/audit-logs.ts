import type { ForumDefaultReaction, ForumTag, GuildThreadChannel, PermissionOverwrite } from "./channels.js"
import { Permissions } from "./guilds.js"
import type { PermissionName } from "./helpers.js"
import { inputId } from "./internal/decode/primitives.js"
import type { PaginationQuery } from "./pagination.js"
import type { User } from "./users.js"

/** Event categories for filtering a community's audit log, such as role changes, bans or invite creation.
 * Pass a value as AuditLogQuery.actionType. These values describe recorded administrative actions, not gateway events
 *
 * @category Guilds and members
 */
export const AuditLogActions: Readonly<{
    /** Community-wide settings changed */
    readonly GuildUpdate: 1
    /** A community channel was created */
    readonly ChannelCreate: 10
    /** A community channel's settings changed */
    readonly ChannelUpdate: 11
    /** A community channel was deleted */
    readonly ChannelDelete: 12
    /** A channel-specific role or member permission overwrite was added */
    readonly ChannelOverwriteCreate: 13
    /** An existing channel-specific permission overwrite changed */
    readonly ChannelOverwriteUpdate: 14
    /** A channel-specific permission overwrite was removed */
    readonly ChannelOverwriteDelete: 15
    /** A member was removed from the community without a ban */
    readonly MemberKick: 20
    /** A bulk membership-pruning action was recorded */
    readonly MemberPrune: 21
    /** An account was banned from the community */
    readonly MemberBanAdd: 22
    /** An account's community ban was lifted */
    readonly MemberBanRemove: 23
    /** A member's community-specific settings or moderation state changed, which can include a `roles` change as MemberRoleUpdate describes */
    readonly MemberUpdate: 24
    /**
     * A member's assigned roles changed.
     * The entry's changes hold one change with key `roles`, whose oldValue and newValue are the member's full role ID
     * lists before and after, as decimal strings. The added roles are those in newValue that oldValue lacks, and the
     * removed roles are those in oldValue that newValue lacks.
     * Fluxer records the same `roles` change on a MemberUpdate entry that changes the roles together with other settings
     */
    readonly MemberRoleUpdate: 25
    /** A member was moved between voice channels */
    readonly MemberMove: 26
    /** A member was disconnected from voice */
    readonly MemberDisconnect: 27
    /** A bot was added to the community */
    readonly BotAdd: 28
    /** A community role was created */
    readonly RoleCreate: 30
    /** A community role's settings changed */
    readonly RoleUpdate: 31
    /** A community role was deleted. For a managed role, a managed_bot_id change can identify the owning bot in oldValue */
    readonly RoleDelete: 32
    /** An invitation code was created */
    readonly InviteCreate: 40
    /** An existing invitation's settings changed */
    readonly InviteUpdate: 41
    /** An invitation code was revoked */
    readonly InviteDelete: 42
    /** A webhook was created */
    readonly WebhookCreate: 50
    /** An existing webhook's settings changed */
    readonly WebhookUpdate: 51
    /** A webhook was deleted */
    readonly WebhookDelete: 52
    /** A custom community emoji was created */
    readonly EmojiCreate: 60
    /** A custom community emoji's metadata changed */
    readonly EmojiUpdate: 61
    /** A custom community emoji was deleted */
    readonly EmojiDelete: 62
    /** A message deletion was recorded, potentially with a consolidated count */
    readonly MessageDelete: 72
    /** A bulk message-deletion action was recorded */
    readonly MessageBulkDelete: 73
    /** A message was pinned */
    readonly MessagePin: 74
    /** A message was unpinned */
    readonly MessageUnpin: 75
    /** A stage instance went live */
    readonly StageInstanceCreate: 83
    /** A live stage instance's topic or settings changed */
    readonly StageInstanceUpdate: 84
    /** A live stage instance ended */
    readonly StageInstanceDelete: 85
    /** A custom community sticker was created */
    readonly StickerCreate: 90
    /** A custom community sticker's metadata changed */
    readonly StickerUpdate: 91
    /** A custom community sticker was deleted */
    readonly StickerDelete: 92
    /** A thread was created */
    readonly ThreadCreate: 110
    /** A thread's settings changed */
    readonly ThreadUpdate: 111
    /** A thread was deleted */
    readonly ThreadDelete: 112
    /** A soundboard sound was added to the community */
    readonly SoundboardSoundCreate: 130
    /** A community soundboard sound was changed */
    readonly SoundboardSoundUpdate: 131
    /** A community soundboard sound was deleted */
    readonly SoundboardSoundDelete: 132
}> = Object.freeze({
    GuildUpdate: 1,
    ChannelCreate: 10,
    ChannelUpdate: 11,
    ChannelDelete: 12,
    ChannelOverwriteCreate: 13,
    ChannelOverwriteUpdate: 14,
    ChannelOverwriteDelete: 15,
    MemberKick: 20,
    MemberPrune: 21,
    MemberBanAdd: 22,
    MemberBanRemove: 23,
    MemberUpdate: 24,
    MemberRoleUpdate: 25,
    MemberMove: 26,
    MemberDisconnect: 27,
    BotAdd: 28,
    RoleCreate: 30,
    RoleUpdate: 31,
    RoleDelete: 32,
    InviteCreate: 40,
    InviteUpdate: 41,
    InviteDelete: 42,
    WebhookCreate: 50,
    WebhookUpdate: 51,
    WebhookDelete: 52,
    EmojiCreate: 60,
    EmojiUpdate: 61,
    EmojiDelete: 62,
    MessageDelete: 72,
    MessageBulkDelete: 73,
    MessagePin: 74,
    MessageUnpin: 75,
    StageInstanceCreate: 83,
    StageInstanceUpdate: 84,
    StageInstanceDelete: 85,
    StickerCreate: 90,
    StickerUpdate: 91,
    StickerDelete: 92,
    ThreadCreate: 110,
    ThreadUpdate: 111,
    ThreadDelete: 112,
    SoundboardSoundCreate: 130,
    SoundboardSoundUpdate: 131,
    SoundboardSoundDelete: 132,
} as const)

/**
 * One currently supported Fluxer audit-action value
 *
 * @category Guilds and members
 */
export type AuditLogActionType = (typeof AuditLogActions)[keyof typeof AuditLogActions]

/**
 * Permission names added or removed by a recorded role change
 *
 * @category Guilds and members
 */
export interface AuditLogPermissionsDiff {
    /** Permission names added by the change */
    readonly added: readonly string[]
    /** Permission names removed by the change */
    readonly removed: readonly string[]
}

/** A value recorded as a setting before or after an audit-log change.
 * The forum shapes come from forum and media channel changes: The available_tags key records ForumTag values, and
 * default_reaction_emoji records a ForumDefaultReaction
 *
 * @category Guilds and members
 */
export type AuditLogChangeValue =
    | string
    | number
    | boolean
    | null
    | readonly string[]
    | readonly number[]
    | AuditLogPermissionsDiff
    | readonly ForumTag[]
    | ForumDefaultReaction

/** Before-and-after information for one field recorded by an audit entry.
 * Inspect key to identify the setting, then oldValue and newValue for the recorded values.
 * An omitted side is unavailable, not equivalent to null or an unchanged value
 *
 * @category Guilds and members
 */
export interface AuditLogChange {
    /** Provider-defined field key, including future field names */
    readonly key: string
    /** Value before the change. Omission is distinct from null */
    readonly oldValue?: AuditLogChangeValue
    /** Value after the change. Omission is distinct from null */
    readonly newValue?: AuditLogChangeValue
}

/** Extra details for an audit record, such as the destination channel or number of affected items.
 * Context fields remain absent when Fluxer did not supply them.
 * Their meaning depends on the entry's actionType
 *
 * @category Guilds and members
 */
export interface AuditLogOptions {
    /** Decimal channel ID relevant to the action */
    readonly channelId?: string
    /** Number of affected entities, including a consolidated deletion count */
    readonly count?: number
    /** Legacy whole-day deletion value recorded for a member ban */
    readonly deleteMemberDays?: string
    /** True when a member changed their own roles through a self-assignable section */
    readonly selfAssignable?: boolean
    /**
     * Milliseconds of recent messages deleted for a member ban, in the unit of BanInput deleteMessagesMs.
     * Present only when Fluxer recorded a positive duration.
     * The value is rounded to whole milliseconds. A source duration whose milliseconds are not a safe integer rejects the REST page or is a malformed gateway dispatch
     */
    readonly deleteMessagesMs?: number
    /** Decimal overwrite target or other action-specific ID */
    readonly id?: string
    /** Provider integration-type value */
    readonly integrationType?: number
    /** Decimal message ID relevant to the action */
    readonly messageId?: string
    /** Number of memberships removed by a prune action */
    readonly membersRemoved?: number
    /** Role name recorded by an applicable action */
    readonly roleName?: string
    /** Channel or permission-overwrite type recorded by an applicable action */
    readonly type?: number
    /** Decimal ID of an invite creator */
    readonly inviterId?: string
    /** Configured invite lifetime in seconds. Fluxer names it max_age */
    readonly maxAgeSeconds?: number
    /** Configured maximum invite uses */
    readonly maxUses?: number
    /** Whether the applicable recorded entity is temporary */
    readonly temporary?: boolean
    /** Invite use count recorded by an applicable action */
    readonly uses?: number
}

/** One recorded administrative action in a community, with any available actor, target, reason and changed settings.
 * The record is frozen. Fetch current resources when a decision depends on their present state.
 * The targetId field can contain an invite code, and reason can contain caller-authored text. Treat both as potentially sensitive
 *
 * @category Guilds and members
 */
export interface AuditLogEntry {
    /** Decimal audit-entry ID */
    readonly id: string
    /** Recorded Fluxer action, compared with AuditLogActions values. An action Fluxer adds later keeps its number here */
    readonly actionType: number
    /** Acting user ID when Fluxer supplied one. "0" is the Fluxer system user, which records a member removal, ban or ban removal that Fluxer staff made and, as a GuildUpdate, an invite pause that Fluxer places, lifts or lets expire */
    readonly userId?: string | null
    /** Affected entity ID or invite code when Fluxer supplied one, not necessarily a decimal ID */
    readonly targetId?: string | null
    /** Recorded audit reason, omitted when the action had none */
    readonly reason?: string
    /** Action-specific context, omitted when no published option applies */
    readonly options?: AuditLogOptions
    /** Changed fields, omitted when the action recorded none */
    readonly changes?: readonly AuditLogChange[]
}

/**
 * Frozen, token-free webhook metadata accompanying an audit-log page
 *
 * @category Guilds and members
 */
export interface AuditLogWebhook {
    /** Decimal webhook ID */
    readonly id: string
    /** Fluxer webhook type: 1 incoming or 2 channel follower */
    readonly type: 1 | 2
    /** Decimal owning guild ID, or null when Fluxer supplied none */
    readonly guildId?: string | null
    /** Decimal destination channel ID, or null when Fluxer supplied none */
    readonly channelId?: string | null
    /** Webhook display name */
    readonly name: string
    /** Webhook avatar hash, or null when Fluxer supplied none */
    readonly avatarHash?: string | null
}

/** One page of administrative records, with public user, token-free webhook and thread details used by that page.
 * Match an entry's userId against users when Fluxer supplied that account. The related resources describe this page only.
 * They do not update the cache or list every community user, webhook and thread
 *
 * @category Guilds and members
 */
export interface AuditLogPage {
    /** Entries from newest to oldest, in descending entry-ID order. Without a filter, a MessageBulkDelete entry that Fluxer
     * merged from single deletions during this read keeps their place but has a new, higher ID. Fluxer names it
     * audit_log_entries
     */
    readonly entries: readonly AuditLogEntry[]
    /** Public user snapshots referenced by this page, without a user-cache write */
    readonly users: readonly User[]
    /** Token-free webhook snapshots referenced by this page */
    readonly webhooks: readonly AuditLogWebhook[]
    /** Snapshots of the threads that this page's thread actions target and that still exist, without a cache write.
     * Match an entry's targetId against their IDs. Empty when Fluxer listed none
     */
    readonly threads: readonly GuildThreadChannel[]
}

/**
 * Common settings for one remote audit-log page request
 *
 * @category Guilds and members
 */
export interface AuditLogQueryBase {
    /** Maximum returned entries, 1–100, default 50 */
    readonly limit?: number
    /** Audit-entry ID for reading older entries, excluding the entry itself. Cannot be combined with after */
    readonly before?: string
    /** Audit-entry ID for reading newer entries, excluding the entry itself. Cannot be combined with before */
    readonly after?: string
    /** Acting-user filter. Omit to include every actor */
    readonly userId?: string
    /** Action filter. Omit to include every action category */
    readonly actionType?: AuditLogActionType
}

/**
 * Optional actor and action filters for reading the audit log.
 * Without either filter, Fluxer replaces neighboring MessageDelete records of one actor in one channel with a single
 * MessageBulkDelete record that carries their count, has a new ID and no longer names a message. Fluxer makes the same
 * change itself about a minute after a deletion, so an unfiltered read only makes it happen sooner. With a filter, the read
 * leaves the log unchanged
 *
 * @category Guilds and members
 */
export interface AuditLogFilter {
    /** Only actions recorded for this acting account, identified by decimal user ID. Omit to include every actor */
    readonly userId?: string
    /** Only records in this AuditLogActions category. Omit to include every action category */
    readonly actionType?: AuditLogActionType
}

/** Read one page of community audit records, optionally for one actor, one action category or both.
 * Omit the query for the newest 50 records
 * @example
 * ```ts
 * import { AuditLogActions, type Client } from "@neontechspace/fluxerly"
 * export function auditExample(client: Client, guildId: string) {
 *     return client.auditLogs.fetchPage(guildId, { actionType: AuditLogActions.GuildUpdate })
 * }
 * export function auditTraversalExample(client: Client, guildId: string) {
 *     return client.auditLogs.iterate(guildId, { actionType: AuditLogActions.GuildUpdate, maxItems: 100 })
 * }
 * ```
 *
 * @category Guilds and members
 */
export type AuditLogQuery = AuditLogQueryBase & AuditLogFilter

/**
 * Settings for reading audit entries from newest to oldest, with explicit limits
 *
 * @category Guilds and members
 */
export interface AuditLogIterationQueryBase extends PaginationQuery {
    /** Exclusive decimal audit-entry cursor selecting older entries */
    readonly before?: string
}

/** Read audit entries from newest to oldest, bounded by the requested page and item limits.
 * PaginationQuery requires maxItems. This iterator yields entries, not the related users and webhooks in each page.
 * Without a filter, Fluxer merges neighboring message deletions while it reads, as AuditLogFilter describes. A merged record
 * gets a new ID, so a scan can miss one that Fluxer merged beyond the current page. Filter by action to read every deletion.
 * Other activity can still change the log between pages
 *
 * @category Guilds and members
 */
export type AuditLogIterationQuery = AuditLogIterationQueryBase & AuditLogFilter

/**
 * Role IDs added to and removed from a member, extracted from an audit-log entry's `roles` change
 *
 * @category Guilds and members
 */
export interface AuditLogRoleDiff {
    /** Decimal role IDs present in newValue and absent from oldValue, deduplicated in order */
    readonly added: readonly string[]
    /** Decimal role IDs present in oldValue and absent from newValue, deduplicated in order */
    readonly removed: readonly string[]
}

/**
 * Added and removed permission names and bitmasks for one permission field such as `permissions`, `allow` or `deny`
 *
 * @category Guilds and members
 */
export interface AuditLogPermissionDiffDelta {
    /** Known permission names added by the change, in Permissions declaration order */
    readonly added: readonly PermissionName[]
    /** Known permission names removed by the change, in Permissions declaration order */
    readonly removed: readonly PermissionName[]
    /** Unsigned 64-bit mask of all added permission bits, including unnamed future bits */
    readonly addedBits: bigint
    /** Unsigned 64-bit mask of all removed permission bits, including unnamed future bits */
    readonly removedBits: bigint
}

/**
 * Permission names and bitmasks added or removed by an audit-log entry's permission changes
 *
 * @category Guilds and members
 */
export interface AuditLogPermissionDiffResult extends AuditLogPermissionDiffDelta {
    /** Added and removed deny permission bits when a channel overwrite entry records a `deny` change */
    readonly denied?: AuditLogPermissionDiffDelta
}

/**
 * Optional settings for `auditLogChanges.overwriteTarget`
 *
 * @category Guilds and members
 */
export interface AuditLogOverwriteTargetOptions {
    /** Fallback overwrite target kind used when Fluxer omits the overwrite `type` field */
    readonly defaultType?: PermissionOverwrite["type"]
}

/**
 * Role or member targeted by a channel permission overwrite audit-log entry
 *
 * @category Guilds and members
 */
export interface AuditLogOverwriteTarget {
    /** Decimal role or member ID targeted by the overwrite */
    readonly id: string
    /** Whether the overwrite targets a role or a community member */
    readonly type: PermissionOverwrite["type"]
}

/**
 * Pure helpers for interpreting Fluxer audit-log change lists and overwrite targets
 *
 * @category Guilds and members
 */
export type AuditLogChangeHelpers = Readonly<{
    /**
     * Compute added and removed role IDs from Fluxer's full-list `roles` audit-log change (`oldValue` and `newValue`).
     * Returns empty frozen arrays when no `roles` change is present
     */
    roleDiff(changes: readonly AuditLogChange[] | undefined): AuditLogRoleDiff
    /**
     * Compute added and removed permissions and bitfields from an audit-log change list.
     * Accepts Fluxer's `permissions` bitfield changes (decimal strings or safe integers), `{ added?, removed? }` diff
     * objects on `permissions_diff` or `permissions` using either Fluxer `SCREAMING_SNAKE` names (such as
     * `MANAGE_GUILD`) or SDK `PermissionName` strings (such as `ManageGuild`), and falls back to `allow` bitfield
     * changes when neither is present. When a channel overwrite entry also records a `deny` change, attaches its delta
     * as `denied`
     */
    permissionDiff(changes: readonly AuditLogChange[] | undefined): AuditLogPermissionDiffResult
    /**
     * Extract the targeted role or member `{ id, type }` from a channel permission overwrite audit-log entry
     * (`ChannelOverwriteCreate`, `ChannelOverwriteUpdate` or `ChannelOverwriteDelete`).
     * Pass `options.defaultType` to supply a fallback when Fluxer omits the overwrite `type`.
     * Returns undefined for other audit actions or when the target ID or overwrite type is unavailable
     */
    overwriteTarget(
        entry: Pick<AuditLogEntry, "actionType" | "options" | "targetId" | "changes">,
        options?: AuditLogOverwriteTargetOptions,
    ): AuditLogOverwriteTarget | undefined
}>

const maxUnsignedPermissionBits = (1n << 64n) - 1n
const decimalBitfieldPattern = /^(?:0|[1-9][0-9]{0,19})$/
const orderedPermissionNames = Object.freeze(Object.keys(Permissions) as PermissionName[])
const permissionNameLookup: ReadonlyMap<string, PermissionName> = (() => {
    const map = new Map<string, PermissionName>()
    for (const name of orderedPermissionNames) {
        map.set(name, name)
        const screaming = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase()
        map.set(screaming, name)
    }
    return map
})()

const overwriteActionTypes: ReadonlySet<number> = new Set([
    AuditLogActions.ChannelOverwriteCreate,
    AuditLogActions.ChannelOverwriteUpdate,
    AuditLogActions.ChannelOverwriteDelete,
])

function stringArray(value: unknown): readonly string[] {
    if (!Array.isArray(value)) return []
    const items: string[] = []
    for (const entry of value) if (typeof entry === "string") items.push(entry)
    return items
}

function parsePermissionBitfield(value: unknown): bigint | undefined {
    if (value === undefined || value === null) return 0n
    if (typeof value === "bigint") return value >= 0n && value <= maxUnsignedPermissionBits ? value : undefined
    if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : undefined
    if (typeof value === "string") {
        const trimmed = value.trim()
        if (!decimalBitfieldPattern.test(trimmed)) return undefined
        const parsed = BigInt(trimmed)
        return parsed <= maxUnsignedPermissionBits ? parsed : undefined
    }
    return undefined
}

function readPermissionsDiffObject(
    value: unknown,
): { readonly added: readonly unknown[]; readonly removed: readonly unknown[] } | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
    const candidate = value as { readonly added?: unknown; readonly removed?: unknown }
    const hasAdded = candidate.added !== undefined
    const hasRemoved = candidate.removed !== undefined
    if (!hasAdded && !hasRemoved) return undefined
    if ((hasAdded && !Array.isArray(candidate.added)) || (hasRemoved && !Array.isArray(candidate.removed)))
        return undefined
    return {
        added: hasAdded ? (candidate.added as readonly unknown[]) : [],
        removed: hasRemoved ? (candidate.removed as readonly unknown[]) : [],
    }
}

function normalizePermissionName(value: unknown): PermissionName | undefined {
    if (typeof value !== "string") return undefined
    const trimmed = value.trim()
    return permissionNameLookup.get(trimmed) ?? permissionNameLookup.get(trimmed.toUpperCase())
}

function parseOverwriteTargetType(value: unknown): PermissionOverwrite["type"] | undefined {
    if (value === 0) return "role"
    if (value === 1) return "member"
    if (typeof value === "string") {
        const normalized = value.trim().toLowerCase()
        if (normalized === "0" || normalized === "role") return "role"
        if (normalized === "1" || normalized === "member") return "member"
    }
    return undefined
}

function parseRoleDiff(changes: readonly AuditLogChange[] | undefined): AuditLogRoleDiff {
    if (!Array.isArray(changes) || changes.length === 0)
        return Object.freeze({ added: Object.freeze([]), removed: Object.freeze([]) })
    const added: string[] = []
    const removed: string[] = []
    const addedSeen = new Set<string>()
    const removedSeen = new Set<string>()
    for (const change of changes) {
        if (typeof change !== "object" || change === null || change.key !== "roles") continue
        const before = stringArray(change.oldValue)
        const after = stringArray(change.newValue)
        const beforeSet = new Set(before)
        const afterSet = new Set(after)
        for (const id of after) {
            if (!beforeSet.has(id) && !addedSeen.has(id)) {
                addedSeen.add(id)
                added.push(id)
            }
        }
        for (const id of before) {
            if (!afterSet.has(id) && !removedSeen.has(id)) {
                removedSeen.add(id)
                removed.push(id)
            }
        }
    }
    return Object.freeze({ added: Object.freeze(added), removed: Object.freeze(removed) })
}

function buildPermissionDelta(addedBits: bigint, removedBits: bigint): AuditLogPermissionDiffDelta {
    const added = orderedPermissionNames.filter((name) => (addedBits & Permissions[name]) === Permissions[name])
    const removed = orderedPermissionNames.filter((name) => (removedBits & Permissions[name]) === Permissions[name])
    return Object.freeze({
        added: Object.freeze(added),
        removed: Object.freeze(removed),
        addedBits,
        removedBits,
    })
}

function diffBitsFromChange(change: AuditLogChange): { readonly added: bigint; readonly removed: bigint } {
    const diff = readPermissionsDiffObject(change.newValue) ?? readPermissionsDiffObject(change.oldValue)
    if (diff !== undefined) {
        let added = 0n
        let removed = 0n
        for (const entry of diff.added) {
            const name = normalizePermissionName(entry)
            if (name !== undefined) added |= Permissions[name]
        }
        for (const entry of diff.removed) {
            const name = normalizePermissionName(entry)
            if (name !== undefined) removed |= Permissions[name]
        }
        return { added, removed }
    }
    const before = parsePermissionBitfield(change.oldValue)
    const after = parsePermissionBitfield(change.newValue)
    if (before !== undefined && after !== undefined) {
        return { added: after & ~before, removed: before & ~after }
    }
    return { added: 0n, removed: 0n }
}

function parsePermissionDiff(changes: readonly AuditLogChange[] | undefined): AuditLogPermissionDiffResult {
    if (!Array.isArray(changes) || changes.length === 0)
        return Object.freeze({
            added: Object.freeze([]),
            removed: Object.freeze([]),
            addedBits: 0n,
            removedBits: 0n,
        })
    let addedBits = 0n
    let removedBits = 0n
    let sawPrimary = false
    let deniedAddedBits = 0n
    let deniedRemovedBits = 0n
    let sawDeny = false
    for (const change of changes) {
        if (typeof change !== "object" || change === null) continue
        if (change.key === "permissions_diff" || change.key === "permissions") {
            sawPrimary = true
            const bits = diffBitsFromChange(change)
            addedBits |= bits.added
            removedBits |= bits.removed
        } else if (change.key === "deny") {
            sawDeny = true
            const bits = diffBitsFromChange(change)
            deniedAddedBits |= bits.added
            deniedRemovedBits |= bits.removed
        }
    }
    if (!sawPrimary) {
        for (const change of changes) {
            if (typeof change !== "object" || change === null || change.key !== "allow") continue
            const bits = diffBitsFromChange(change)
            addedBits |= bits.added
            removedBits |= bits.removed
        }
    }
    const primary = buildPermissionDelta(addedBits, removedBits)
    if (!sawDeny) return primary
    return Object.freeze({
        ...primary,
        denied: buildPermissionDelta(deniedAddedBits, deniedRemovedBits),
    })
}

function isOmittedOverwriteType(value: unknown): boolean {
    return value === undefined || value === null || (typeof value === "string" && value.trim() === "")
}

function parseOverwriteTarget(
    entry: Pick<AuditLogEntry, "actionType" | "options" | "targetId" | "changes">,
    options?: AuditLogOverwriteTargetOptions,
): AuditLogOverwriteTarget | undefined {
    if (typeof entry !== "object" || entry === null || !overwriteActionTypes.has(entry.actionType)) return undefined
    let rawId: unknown = entry.options?.id
    let rawType: unknown = isOmittedOverwriteType(entry.options?.type) ? undefined : entry.options?.type
    if (Array.isArray(entry.changes)) {
        for (const change of entry.changes) {
            if (typeof change !== "object" || change === null) continue
            if (rawId === undefined && change.key === "id") rawId = change.newValue ?? change.oldValue
            if (rawType === undefined && change.key === "type") {
                const candidate = !isOmittedOverwriteType(change.newValue) ? change.newValue : change.oldValue
                if (!isOmittedOverwriteType(candidate)) rawType = candidate
            }
        }
    }
    if (rawId === undefined) rawId = entry.targetId
    const id = inputId(rawId)
    const explicitType = parseOverwriteTargetType(rawType)
    const fallbackType =
        isOmittedOverwriteType(rawType) && (options?.defaultType === "role" || options?.defaultType === "member")
            ? options.defaultType
            : undefined
    const type = explicitType ?? fallbackType
    if (id === undefined || type === undefined) return undefined
    return Object.freeze({ id, type })
}

/**
 * Pure helpers for parsing Fluxer audit-log role diffs, permission diffs and permission-overwrite targets
 *
 * @category Guilds and members
 */
export const auditLogChanges: AuditLogChangeHelpers = Object.freeze({
    roleDiff: parseRoleDiff,
    permissionDiff: parsePermissionDiff,
    overwriteTarget: parseOverwriteTarget,
})
